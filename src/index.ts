/**
 * Point d'entrée du gateway Yuki.
 *
 * La porte de compatibilité GPU est franchie AVANT l'ouverture du port. En mode
 * strict, un refus laisse la porte fermée MAIS le serveur HTTP démarre quand
 * même : la page `/config` reste accessible pour corriger le profil (invariant
 * Lot 11 : « le paramétrage ne dépend jamais du fonctionnement applicatif »).
 *
 * Lot 11 — ORDRE D'INITIALISATION CRITIQUE :
 *   1. charger la configuration (store + env + défauts) ;
 *   2. PONT des clés du store vers `process.env` ;
 *   3. créer le logger (sa redaction capte alors les clés du store) ;
 *   4. passer en plus explicitement les clés du store au logger.
 * Sans cet ordre, une clé issue du store fuiterait dans les logs.
 *
 * Lot 2 : composition root. On câble les ports (`src/delegation`) sur leurs
 * implémentations SDK (`src/pi/sdk/**`, exposées via la façade `src/pi`) :
 * `JobStore` + `JobQueue` + worker lourd + service de délégation injectés dans
 * le `PiHost`. ⚠️ Aucun import direct de `src/pi/sdk/**` ici.
 */

import { llmRouting, signatureRouting } from "./llm/routing.js";
import { migrerCatalogue, reprendreDefautsDepuisRoles } from "./llm/catalogue.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  AgentDirectoryService,
  AgentExecutionService,
  ExecutionsAgentsBots,
  AgentFileTransferService,
  AgentHub,
  AgentLockService,
  AgentStore,
  ApprovalRegistry,
  AuditLog,
  caDirectoryIn,
  CertificateAuthority,
  closeAgentsServer,
  createAgentsServer,
  DirectoriesAgentsBots,
  installServerCertificateReload,
  localIpAddresses,
  maxSizeBytesFromMb,
  PairingManager,
  PreAutorisationStore,
  agentAutorisePourBot,
  serverCertificateNames,
  startAgentsServer,
  uncoveredLocalAddresses,
  type AgentLevel,
} from "./agents/index.js";
import type { AgentsApiDeps } from "./gateway/routes/agents.js";
import { InstancePasswordStore } from "./security/instance-password.js";
import { SecretRequestRegistry } from "./secrets/requests.js";
import { SecretStore } from "./secrets/store.js";

import { loadEnv, type CompatMode, type LlmMissingKeyMode } from "./config/env.js";
import {
  construireWorkerLourdSiAutorise,
  preparerMultiBot,
  purgerArchivesBots,
  workerLourdAutorise,
} from "./bots/index.js";
import { creerOutilsBots, type OutilsBot } from "./bots/outils.js";
// ⚠️ UNE SEULE PERSONNALITÉ : résolution champ → fichier du bot → fichier
// HISTORIQUE d'instance → défaut livré (`candidatsPersonnalite` ordonne les deux
// fichiers, du plus spécifique au plus général).
import { candidatsPersonnalite, resoudrePersonnaliteBot } from "./bots/personnalite-bot.js";
import { composerPromptLourd } from "./bots/prompt-lourd.js";
import {
  type PersonnaliteConnue,
} from "./bots/personnalite-garde.js";
// ⚠️ PROMPT DU TOUR : recomposition à CHAQUE tour (identité, personnalité,
// prompt léger/lourd, outils, voix) — éditer l'un prend effet au message suivant.
import { creerPortPromptDuTour } from "./bots/prompt-du-tour.js";
// ⚠️ LOT 36 (L3-d) : la Map des `PiHost` PAR BOT (`host` reste celui du bot du run).
import { HostsBots } from "./bots/hosts.js";
import { ExecutionBots } from "./bots/execution.js";
import { compterSessionsPi } from "./bots/admin.js";
import { WorkersLourdsBots } from "./bots/workers.js";
import { CAPACITES_BOT, type CapaciteBot, type RegistreBots } from "./bots/registry.js";
import {
  ComfyClient,
  ComfyWorkflowStore,
  GeneratedImagesStore,
  createComfyGenerator,
  type ComfyImageFinalPromptView,
  type ComfyImageView,
  type ImagesGatewayPort,
} from "./comfy/index.js";
import {
  blocDescriptionVision,
  blocEchecVisionRepli,
  createFilesService,
  createGeneratedImageFiles,
  FilesStore,
  messageSansVisionSansRepli,
  planVision,
} from "./files/index.js";
import { AvatarStore } from "./identity/avatar.js";
import {
  CHAT_JUDGE_TIMEOUT_MS,
  CHAT_REPLY_TIMEOUT_MS,
  ChatMirrorStore,
  ChatService,
  MattermostAttachmentCache,
  MattermostChatAdapter,
  type ChatReplyJudge,
  type ChatReplyMode,
  type ChatReplySettingsPatch,
  type ChatReplyStyle,
  type ChatQuoteAuthor,
  type CibleEnvoi,
  type ProgrammationInput,
  type RemoteMessage,
  type RemotePlatform,
  type PersonnaliteDuBot,
  buildJudgePrompt,
  chatJudgeSystemPrompt,
  createChannelAwareWaker,
  createChannelPostPort,
  createRemoteReplyGenerator,
  createReplyMessagePort,
  EnvoisProgrammesService,
  EnvoisProgrammesStore,
  effectiveQuoteAuthor,
  effectiveReplyStyle,
  parseJudgeAnswer,
  mirrorPlatformOf,
  normalizeReplyMode,
  getAdapter,
  promptRedacteurDuBot,
  runPlatformOf,
  registerAdapterProvider,
} from "./chat/index.js";
import { MM_MAX_DOWNLOAD_BYTES } from "./chat/mattermost/types.js";
import {
  CanauxBots,
  ProprietairesCanaux,
  cheminProprietairesCanaux,
} from "./chat/canaux-bot.js";
import {
  jetonChatDeBot,
  nomSecretChat,
  nomsSecretsChat,
  PLATEFORMES_CHAT,
  resoudreJetonsChatBots,
  type JetonChat,
  type PlateformeChat,
  type ResolutionJetonsChat,
} from "./chat/jetons-bot.js";
import { AdaptateursChatBots, cleAdaptateur } from "./chat/adaptateurs-bots.js";
import {
  botDeSecretChat as botSecretDeChat,
  type BilanPlateformesAChaud,
  type EtatPlateformeAChaud,
  type PlateformesAChaudPort,
} from "./chat/plateformes-a-chaud.js";
import { DiscordChatAdapter, discordAttachmentPort } from "./chat/discord/adapter.js";
import { ChatAttachmentCache } from "./chat/attachments.js";
import { DISCORD_MAX_DOWNLOAD_BYTES } from "./chat/discord/types.js";
import { prepareMessageImages } from "./chat/mattermost/attachments.js";
import { cablageMattermostBot, type CablageMattermostBot } from "./chat/mattermost/url-bot.js";
import type { ChatDiscordPort, ChatMattermostPort } from "./gateway/routes/chat.js";
import { describeWriteFailure, inspectMountPoints, mountPoints, probeWritable } from "./config/paths.js";
import { creerConfigsBots } from "./config/bots.js";
import type { ConfigRuntime } from "./config/runtime.js";
import {
  createDelegationService,
  evenementsDuBot,
  portDelegationBot,
  type DelegationService,
  type HeavyWorker,
  type LightWaker,
} from "./delegation/index.js";
import {
  createServer,
  installGracefulShutdown,
  RESTART_REASON,
  startServer,
} from "./gateway/server.js";
import { createWsTransport, type AgentsGatewayPort } from "./gateway/ws/server.js";
import { effectiveTimeZone } from "./pi/timestamp.js";
import type {
  CapturedScreenshotView,
  ScreenshotGatewayPort,
  ScreenshotViewEvent,
} from "./agents/execution.js";
import type { Transport } from "./gateway/ws/transport.js";
import type { SubsystemsSnapshot } from "./gateway/routes/health.js";
import type { VoiceApiDeps } from "./gateway/routes/voices.js";
import type { MemoryBotAdmin } from "./gateway/routes/memory.js";
import {
  DEFAULT_TTS_TEST_TEXT,
  TtsDiagnostics,
  TTS_PROBE_CACHE_TTL_MS,
  TTS_PROBE_TIMEOUT_MS,
  type EngineConfigPort,
  type TtsApiDeps,
} from "./gateway/routes/tts.js";
import { detectGpus } from "./gpu/detect.js";
import { runGate, type GateCompatConfig } from "./gpu/gate.js";
import { loadCompatManifest, loadProfiles } from "./gpu/profiles.js";
import { formatReportConsole } from "./gpu/report.js";
import { JobQueue, JobStore } from "./jobs/index.js";
import {
  HEAVY_SYSTEM_PROMPT_FALLBACK,
  PERSONNALITE_FALLBACK,
  appendVoiceInstruction,
  avertirSiPromptLegerIncomplet,
  avertirSiPromptsASurveiller,
  composerPromptSysteme,
  evaluateMissingKeyPolicy,
  resolveAvailability,
  toolAllowlist,
  toolAllowlistForChat,
  type ChatOriginMode,
  type EffectiveLlmConfig,
  type ToolAllowlistOptions,
} from "./llm/index.js";
import {
  createLibrarianArchiveService,
  createLibrarianClient,
  LibrarianShotsStore,
  LIBRARIAN_SYNTHESIZER_SYSTEM_PROMPT,
  type LibrarianShotView,
} from "./librarian/index.js";
import {
  PREPARATION_MCP_VIDE,
  lireServeursMcp,
  preparerMcpDesBots,
  testerServeurMcp,
  type BotMcpDeclare,
  type PortAgentMcp,
  type PreparationMcp,
} from "./mcp/index.js";
import { collectSecretValues, createLogger } from "./observability/logger.js";
import {
  ConsolidationArchiveStore,
  ConsolidationBots,
  ConsolidationHebdo,
  ConversationArchiveStore,
  FICHIER_ETAT_CONSOLIDATION_BOTS,
  FabriqueMemoireBots,
  HeritageAdminService,
  HeritageStore,
  MemoryService,
  REACTIONS_SOURCE,
  ServicesMemoireBots,
  contexteModeleDepuisFichier,
  memoryWriteModelReference,
  ouvrirStoresMemoireBot,
} from "./memory/index.js";
import { PersonalityStore } from "./personality/index.js";
import {
  createPushSender,
  createPushService,
  loadOrCreateVapidKeys,
  PushSubscriptionStore,
  type PushService,
} from "./push/index.js";
import type { PushApiDeps } from "./gateway/routes/push.js";
import {
  ReactionStore,
  regularityMemory,
  type ReactionRegularity,
} from "./reactions/index.js";
import {
  ReglesAdminEffectives,
  RulesStore,
  portReglesDuBot,
} from "./rules/index.js";
import { portConsignes } from "./consignes/index.js";
import {
  BalayeurBots,
  DeclencheurJournal,
  SourcesInbox,
  SourcesParBot,
  SourcesService,
  SourcesStore,
  filtreAgentVisible,
  nomsSecretsSource,
  brancherPreAutorisationsParBot,
  portPreAutorisations,
  type ModeBots,
  type ModificationTacheInput,
  type PileSourcesBot,
  type PlanificationTacheInput,
} from "./sources/index.js";
import { FabriquePilesSources, creerResolveurEnvBot } from "./sources/pile-bot.js";
import {
  hoteSansHost,
  portEnvoisPourBot,
  portPlanificationPourBot,
} from "./sources/ports-bot.js";
import { createAgentMcpExecuteur, createPiHost, createRemoteRunTools, resolveToolWatchdogMs, createSdkConsolidationHebdoExtractor, createSdkHeavyWorker, createSdkLibrarianSynthesizer, createSdkMemoryExtractor, createSdkPromptWriter, createSdkRecapWriter, createSdkVisionDescriber, sdkVisionImageResizer, type HeavyLibrarianPorts, type PiHost, type PiHostOptions, type PiThinkingLevel, type RemoteRunLibrarianPorts, type SdkToolEvent } from "./pi/index.js";
import { createRecapService } from "./recap/index.js";
import {
  AudioCppClient,
  EngineCapabilitiesProbe,
  EngineConfigStore,
  TtsDownloadManager,
  VoiceStore,
  createAudioCppSynthesizer,
  isTtsEnabled,
  readTtsOptions,
  voiceRefOf,
  type SegmentSynthesizer,
  type Voice,
} from "./tts/index.js";
import type { ModelAvailability } from "./delegation/index.js";

const FALLBACK_SYSTEM_PROMPT =
  "Tu es Yuki, un assistant conversationnel généraliste. Réponds de manière claire et concise.";

/**
 * Période du balayage de RÉTENTION du volume `state` (10 min) : pièces jointes,
 * IMAGES GÉNÉRÉES et CAPTURES du libraire. Court assez pour qu'un expiré ne
 * survive pas longtemps, long assez pour ne rien coûter (lecture des seules
 * métadonnées des répertoires concernés). ⚠️ Un SEUL balayage pour les trois :
 * c'est ce qui garantit qu'un même réglage (`files.retentionDays`) produit la
 * même purge partout.
 */
const FILES_PURGE_INTERVAL_MS = 10 * 60_000;

function loadTextFile(path: string, fallback: string): string {
  try {
    const content = readFileSync(path, "utf8").trim();
    return content.length > 0 ? content : fallback;
  } catch {
    return fallback;
  }
}

/** Extrait le message d'une erreur inconnue (jamais un `[object Object]`). */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function effectiveLlmConfig(config: ConfigRuntime): EffectiveLlmConfig {
  return llmRouting(config).effective;
}

/**
 * Référence `<fournisseur>/<modèle>` du modèle de vision du CATALOGUE, ou `""`
 * quand aucun modèle de vision n'est sélectionné (`llm.defaut.vision` /
 * `llm.bot.vision` vides ⇒ aucun repli).
 *
 * ⚠️ Relue à CHAQUE usage (`apply: hot`) : changer la sélection dans `/config`
 * prend effet sans redémarrage (la sélection du bot ACTIF est celle de la pile).
 */
function referenceVision(config: ConfigRuntime): string {
  return llmRouting(config).visionReference;
}

async function main(): Promise<void> {
  // --- (1) Configuration : store + env + défauts ----------------------------
  const envBrut = loadEnv();
  // MULTI-BOT (lot 35a) — lit `state/bots.json`, migre la disposition mono-bot
  // si nécessaire, puis renvoie l'`Env` EFFECTIF (chemins du bot actif).
  // ⚠️ Peut REFUSER le démarrage (`DemarrageRefuseError` : MIGRATION_PARTIELLE,
  // MIGRATION_ECHOUEE, REGISTRE_INVALIDE) : jamais de fonctionnement à moitié
  // migré. Rien de VISIBLE ne change : seuls les chemins changent.
  const bots = preparerMultiBot(envBrut);
  const env = bots.env;
  // --- LOT 36 (L3-a) : LA CONFIGURATION PAR BOT ----------------------------
  // Un `ConfigRuntime` PAR BOT : même store COMMUN (l'INSTANCE, fichier unique),
  // overlay PROPRE à chaque bot (`<state>/bots/<id>/config.overlay.json`).
  // ⚠️ MULTI-BOT (lot 35b), inchangé : la configuration d'un bot vit dans son
  // overlay ; le store commun reste la configuration d'INSTANCE. En mode mono-bot
  // historique (`bots.bot` nul), le bot de la pile est `yuki` — même chemin, donc
  // aucun changement de comportement.
  // ⚠️ La Map couvre les bots À DÉMARRER (L1) — TOUS les `actif: true`, plus
  // aucun plafond — et le bot de la PILE (toujours indispensable, mode mono
  // inclus). Elle n'est PAS encore branchée sur les piles (L3-b/L3-d).
  const promptsLivres = {
    light: loadTextFile(env.piSystemPromptPath, FALLBACK_SYSTEM_PROMPT),
    heavy: loadTextFile(env.piHeavySystemPromptPath, HEAVY_SYSTEM_PROMPT_FALLBACK),
    // ⚠️ PERSONNALITÉ livrée (2026-11-13) : elle est passée EXPLICITEMENT, sinon
    // `promptDefaults` fourni sans elle signifierait « aucune personnalité »
    // (`src/config/runtime.ts`) — et le défaut par défaut serait VIDE.
    personnalite: loadTextFile(env.piPersonnalitePath, PERSONNALITE_FALLBACK),
  };
  // ⚠️ LOT 45 : le bot du RUN est le PREMIER à démarrer (par `ordre`, puis `id`)
  // — plus de « bot du run », plus aucun identifiant privilégié. En mode
  // mono-bot historique, `preparerMultiBot` rend le bot historique : il n'y a
  // donc JAMAIS de valeur en dur ici.
  const botDuRun: string = bots.bot.id;
  const configsBots = creerConfigsBots({
    env,
    bots: bots.aDemarrer.map((entree) => entree.id),
    pile: botDuRun,
    promptDefaults: promptsLivres,
  });
  // ⚠️ NON-RÉGRESSION : `config` EST l'entrée de la Map pour le bot de la pile —
  // jamais un second runtime pour le même bot (deux caches de son overlay
  // divergeraient). Les appelants existants (routes d'instance, `getSubsystems`,
  // ~225 références) continuent d'utiliser CETTE configuration-là.
  const configDuRun = configsBots.get(botDuRun);
  if (!configDuRun) {
    // Impossible : `creerConfigsBots` garantit la présence du bot de la pile.
    throw new Error(
      `Configuration introuvable pour le bot « ${botDuRun} » : démarrage impossible.`,
    );
  }
  const config = configDuRun;

  // --- (2) Pont des clés du store vers `process.env` ------------------------
  // `models.json` référence `$YUKI_LLM_<ROLE>_API_KEY` : le SDK les résout dans
  // l'environnement au moment de la requête.
  config.bridgeSecrets();

  // --- (3) Logger (redaction des clés d'env ET du store) --------------------
  // ⚠️ Liste MUTABLE EN PLACE : le logger en garde la RÉFÉRENCE. Une clé saisie
  // APRÈS le démarrage (via /config) doit être masquée elle aussi ; on la
  // rafraîchit donc à chaque changement de configuration (voir `config.subscribe`
  // plus bas). Un instantané figé laisserait fuir la NOUVELLE clé dans les logs.
  const secretValues: string[] = [
    ...collectSecretValues(),
    ...config.secretValues(),
  ];
  const logger = createLogger({
    level: env.logLevel,
    secretValues,
  });

  // --- MULTI-BOT (lot 35a) : ce que le démarrage doit DIRE -------------------
  // Aucune fonction visible : uniquement du journal (migration effectuée,
  // surcharges de déploiement ignorées, bot actif).
  for (const avertissement of bots.avertissements) {
    logger.warn("bots.avertissement", { detail: avertissement });
  }
  if (bots.mode === "multi" && bots.bot !== null) {
    logger.info("bots.actif", {
      bot: bots.bot.id,
      ordre: bots.bot.ordre,
      migration: bots.migration,
      racine: bots.chemins?.racine ?? null,
      sessions: bots.chemins?.sessions ?? null,
    });
  } else {
    logger.info("bots.mono", { migration: bots.migration });
  }
  // --- LOT 45 : QUI DOIT TOURNER, et le bot du RUN --------------------------
  // ⚠️ Plus de « bot du run » : `bot_courant` est le PREMIER à démarrer (par
  // `ordre`), aucun identifiant privilégié. `a_demarrer` porte TOUS les
  // `actif:true` (plus aucun plafond). Le NOMBRE est journalisé exprès : si
  // chaque bot démarre, la RAM monte, et l'utilisateur doit voir ce qu'il a lancé.
  logger.info("bots.demarrage", {
    mode: bots.mode,
    bot_courant: bots.bot.id,
    nombre: bots.aDemarrer.length,
    a_demarrer: bots.aDemarrer.map((entree) => entree.id).join(","),
  });

  // --- LOT 36 (L3-a) : les configurations PAR BOT construites ----------------
  // ⚠️ Ce que le démarrage doit DIRE : pour quels bots une configuration existe
  // (bots à démarrer + bot de la pile). Les replis d'un bot AUTRE que la pile
  // sont journalisés un par un — sans quoi un overlay illisible (EACCES, JSON
  // cassé) ferait tourner ce bot avec les défauts en silence. Ceux de la pile
  // sont journalisés plus bas (`config.store.fallback`, section (4)).
  logger.info("bots.config", {
    bots: [...configsBots.keys()].join(","),
    pile: botDuRun,
  });
  for (const [botId, runtime] of configsBots) {
    if (botId === botDuRun) continue;
    for (const warning of runtime.warnings) {
      logger.warn("config.bot.fallback", { bot: botId, detail: warning });
    }
    // ⚠️ Mêmes diagnostics de PROMPT que le bot de la pile (nom en dur, personnalité
    // déjà présente dans le prompt enregistré) : un bot secondaire a SON overlay,
    // donc ses propres textes — les signaler seulement pour la pile laisserait les
    // autres mentir en silence.
    avertirSiPromptsASurveiller(
      logger,
      {
        personnalite: runtime.getString("prompts.personnalite"),
        light: runtime.getString("prompts.light"),
        heavy: runtime.getString("prompts.heavy"),
      },
      {
        personnalite: runtime.originOf("prompts.personnalite"),
        light: runtime.originOf("prompts.light"),
        heavy: runtime.originOf("prompts.heavy"),
      },
      botId,
    );
  }

  // --- CAPACITÉS DU BOT ACTIF (lot 35h) -------------------------------------
  // ⚠️ Les capacités qui OUVRENT les outils sont celles du BOT ACTIF, lues UNE
  // fois ici dans le registre `state/bots.json` — JAMAIS une valeur reçue d'un
  // client (corps de requête ou message) : sinon un appelant choisirait ses
  // propres pouvoirs. Le bot du run porte TOUJOURS un enregistrement
  // (`preparerMultiBot` en rend un, mono-bot historique inclus).
  const capacitesBot: readonly CapaciteBot[] = bots.bot.capacites;
  /**
   * ⚠️ LOT 36 (L6/L7) — LES CAPACITÉS D'UN BOT DONNÉ.
   *
   * Le bot de la pile rend EXACTEMENT `capacitesBot` (mono-bot inclus : registre
   * absent ⇒ toutes). Un autre bot rend ses capacités d'enregistrement ; un bot
   * inconnu (supprimé entre-temps) aussi, plutôt que de lui fermer ses outils
   * par accident : la règle de `registry.ts` est qu'un bot sans `capacites`
   * reçoit les capacités historiques.
   */
  /**
   * ⚠️ LOT 36 (L6) — LE SERVICE D'EXÉCUTION D'UN BOT.
   *
   * Le bot du RUN rend `agentExecution` (le même objet qu'avant L6) ; un autre
   * bot reçoit le SIEN, construit dans la Map des services (même store, même
   * hub, même TLS). Aucun repli vers le service d'un autre bot : sa visibilité
   * serait celle d'un autre.
   */
  const executionDuBot = (botId: string): AgentExecutionService | undefined =>
    botId === botDuRun ? agentExecution : executionsAgents?.pour(botId);

  const capacitesDuBot = (botId: string): readonly CapaciteBot[] => {
    if (botId === botDuRun) return capacitesBot;
    const enregistre = bots.registre?.bots.find((entree) => entree.id === botId);
    return enregistre?.capacites ?? CAPACITES_BOT;
  };
  /**
   * ⚠️ NOM AFFICHÉ d'un bot — LA source de l'identité injectée dans le prompt
   * (`<identite>`, `src/llm/prompt-systeme.ts`). Le bot de la pile rend son
   * enregistrement (`bots.bot.nom`), un autre le sien ; un bot inconnu rend son
   * IDENTIFIANT plutôt qu'un nom inventé. Aucun nom en dur n'existe dans le code.
   */
  const nomDuBot = (botId: string): string => {
    if (botId === botDuRun) return bots.bot.nom;
    const enregistre = bots.registre?.bots.find((entree) => entree.id === botId);
    return enregistre?.nom ?? botId;
  };
  /**
   * ⚠️ GARDE DE FOND : les NOMS des AUTRES bots de l'instance, capturés AU
   * DÉMARRAGE (le registre n'est jamais relu à chaque tour). Ils servent à
   * SIGNALER (`personnalite.nom_autre_bot`) une personnalité qui cite un autre
   * bot — avertissement, jamais blocage : citer un autre bot peut être légitime.
   */
  const autresBotsDuBot = (botId: string): string[] => {
    const noms: string[] = [];
    for (const entree of bots.registre?.bots ?? []) {
      if (entree.id === botId) continue;
      const nom = (entree.nom ?? "").trim();
      if (nom !== "") noms.push(nom);
    }
    return noms;
  };
  logger.info("bots.capacites", {
    bot: botDuRun,
    capacites: capacitesBot.join(","),
    // ⚠️ Sans `execution` ni `delegation`, il n'y a AUCUN worker lourd (voir plus
    // bas) : c'est ce qui rend l'absence de `run_command` structurelle.
    worker_lourd: workerLourdAutorise(capacitesBot),
  });

  // --- VISIBILITÉ DES AGENTS (lot 35g) : le BOT DU RUN ----------------------
  // ⚠️ L'identité du bot qui décide de la visibilité des agents vient d'ICI,
  // UNE fois au démarrage (`state/bots.json`), JAMAIS d'un corps de requête, d'un
  // argument d'outil ou d'un message : sinon un appelant choisirait son identité
  // et verrait les agents des autres bots. C'est le bot du RUN (premier par
  // `ordre`), jamais un identifiant en dur.
  const botCourant = (): string => botDuRun;
  logger.info("agents.visibilite.bot", { bot: botDuRun });

  // --- Détection précoce des volumes `rw` non inscriptibles ------------------
  // Une cause système (montage `ro`, permissions, volume absent) ne se
  // manifesterait sinon qu'à la première écriture — et le store de config n'est
  // écrit qu'au premier « Enregistrer » de /config. On prévient donc TÔT, en
  // traduisant le CODE d'erreur réel en conseil EXACT (jamais une cause inventée).
  // On NE sort PAS : la page /config doit rester joignable (invariant Lot 11).
  for (const mount of mountPoints(env)) {
    if (mount.mode !== "rw") continue;
    const probe = probeWritable(mount.containerPath);
    if (probe.writable) continue;
    logger.error("volume.unwritable", {
      volume: mount.id,
      path: mount.containerPath,
      ...(probe.code ? { code: probe.code } : {}),
      ...(probe.error ? { error: probe.error } : {}),
      hint: describeWriteFailure({
        volume: mount.id,
        path: mount.containerPath,
        code: probe.code,
        service: "gateway",
      }),
    });
  }

  // --- (4) Replis du store + import unique de `models.json` -----------------
  for (const warning of config.warnings) {
    logger.warn("config.store.fallback", { detail: warning });
  }
  const modelsPath = join(env.piAgentDir, "models.json");
  if (config.isStoreEmpty() && existsSync(modelsPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(modelsPath, "utf8"));
      const imported = config.importLegacyModels(parsed);
      if (imported.length > 0) {
        logger.info("config.models.imported", { fields: imported, from: modelsPath });
      }
    } catch (error) {
      logger.warn("config.models.import_failed", {
        from: modelsPath,
        error: messageOf(error),
      });
    }
  }

  // --- CATALOGUE de fournisseurs et de modèles : reprise ----------------------
  // ⚠️ ORDRE CRITIQUE — deux reprises, dans CET ordre :
  //  ① `reprendreDefautsDepuisRoles` : si le catalogue est DÉJÀ rempli (installation
  //    passée par le lot A) mais que `llm.defaut.*` est vide, les modèles réglés par
  //    `llm.light.model` / `llm.heavy.model` / `llm.vision.model` sont REPORTÉS sur
  //    le `modeleId` correspondant. C'est le filet qui empêche TOUS les bots de
  //    perdre leur modèle ;
  //  ② `migrerCatalogue` : au PREMIER démarrage seulement (`llm.catalogueMigre`),
  //    les fournisseurs et les modèles sont créés depuis ces mêmes réglages, et
  //    les défauts de rôle sont posés dans le même appel.
  // ⚠️ L'ordre n'est pas cosmétique : ① lit les valeurs historiques du FICHIER,
  // et ② réécrit ce fichier (les clés retirées du schéma n'y survivent pas).
  // Best-effort dans les deux cas : un échec est journalisé, jamais bloquant.
  reprendreDefautsDepuisRoles(config, (evenement, donnees) => {
    if (evenement === "llm.anciennes_cles_ignorees" || evenement.endsWith(".echec") ||
        evenement === "llm.role.defaut_non_repris") {
      logger.warn(evenement, donnees);
      return;
    }
    logger.info(evenement, donnees);
  });
  migrerCatalogue(config, (evenement, donnees) => logger.info(evenement, donnees));

  const profiles = loadProfiles(env.configDir);
  const manifest = loadCompatManifest(env.configDir);

  const detection = detectGpus({
    command: env.gpuCmd,
    fixture: env.gpuFixture,
    commandFromEnv: env.gpuCmdFromEnv,
  });

  const gateConfig: GateCompatConfig = {
    compatMode: config.getString("gpu.compatMode") as CompatMode,
    profile: config.getString("gpu.profile") || null,
    minDriver: config.getNumber("gpu.minDriver"),
  };
  const gate = runGate({ config: gateConfig, profiles, manifest, detection }, logger);

  if (!gate.passed) {
    // On NE sort PAS : la page `/config` doit rester joignable pour corriger le
    // profil. `gatePassed: false` ⇒ `/health/ready` reste 503.
    process.stdout.write(`${formatReportConsole(gate.report)}\n`);
    logger.error("gateway.startup refused (configuration à corriger via /config)", {
      resolvedProfile: gate.report.resolvedProfile,
      resolution: gate.report.resolution,
      missingCapabilities: gate.report.missingCapabilities,
    });
  }

  // --- LLM : config effective + disponibilité (aucun appel réseau) ----------
  const initialRouting = llmRouting(config);
  // ⚠️ LOT B : l'état des RÔLES est DIT au démarrage — modèle retenu, provenance
  // (`bot` / `defaut` / `aucun`) et DÉGRADÉS. Un rôle sans modèle utilisable ne
  // bloque pas le démarrage (le gateway doit rester joignable pour corriger dans
  // `/config`) : il est nommé, avec la raison.
  logger.info("llm.roles.resolus", {
    light: initialRouting.models.light.reference || null,
    heavy: initialRouting.models.heavy.reference || null,
    vision: initialRouting.visionReference || null,
    provenance: initialRouting.provenance,
  });
  for (const degrade of initialRouting.degrade) {
    logger.warn("llm.role.modele_introuvable", {
      role: degrade.role,
      code: degrade.code,
      modele: degrade.modeleId,
      remede:
        "choisissez un modèle existant dans /config → onglet « Modèles » (défaut " +
        "d'instance) ou sur la page du bot",
    });
  }
  const resolveAvail = (botId = config.botId) => resolveAvailability(process.env, llmRouting(config, botId));
  const availabilityPort: ModelAvailability = {
    isAvailable: (role, botId) => resolveAvail(botId).isAvailable(role),
  };

  const missingKeyMode = config.getString("llm.missingKeyMode") as LlmMissingKeyMode;
  const availabilityAtStart = resolveAvail();
  const missingKey = evaluateMissingKeyPolicy(availabilityAtStart, missingKeyMode);
  logger.info("llm.availability", {
    mode: missingKeyMode,
    light: availabilityAtStart.light.status,
    light_key: availabilityAtStart.light.keyPresent,
    heavy: availabilityAtStart.heavy.status,
    heavy_key: availabilityAtStart.heavy.keyPresent,
  });

  if (missingKey.refuse) {
    logger.error("gateway.startup refused (clé LLM manquante)", {
      missing: missingKey.missing,
      mode: missingKeyMode,
    });
    process.exitCode = 1;
    return;
  }

  const lightRef = initialRouting.models.light.reference;
  const lightThinking = initialRouting.models.light.defaultThinking;
  // Références « vivantes » (relues à chaque appel) : un changement de modèle
  // (`apply: hot`) profite aux NOUVELLES utilisations (jobs de fond, prochain
  // run de conversation) sans redémarrage. Les valeurs ci-dessus ne servent
  // qu'à l'initialisation (création du host, libellés de démarrage).
  const liveLightReference = (botId = config.botId): string =>
    llmRouting(config, botId).models.light.reference;
  const liveHeavyReference = (botId = config.botId): string =>
    llmRouting(config, botId).models.heavy.reference;
  const liveHeavyThinking = (botId = config.botId): PiThinkingLevel =>
    llmRouting(config, botId).effective.heavy.thinking;
  const liveLightThinking = (botId = config.botId): PiThinkingLevel =>
    llmRouting(config, botId).effective.light.thinking;

  /**
   * ⚠️ VISION DE REPLI — modèle DÉDIÉ (`llm.vision.baseUrl` + `llm.vision.model`
   * + `llm.vision.apiKey`) : UNE seule instance pour toute l'installation, donc
   * le cache « une seule description par image » est partagé par la
   * conversation, les canaux et le worker lourd.
   *
   * La référence est relue à CHAQUE usage (`apply: hot`) : changer le modèle de
   * vision dans `/config` prend effet sans redémarrage (le provider
   * `llm-vision` de `models.json` est réécrit par l'abonnement à la config).
   * Référence vide (défaut) ⇒ `not_configured`, donc comportement INCHANGÉ
   * (l'image n'est pas envoyée et c'est DIT).
   */
  const visionDescriber = createSdkVisionDescriber({
    cwd: env.piCwd,
    agentDir: env.piAgentDir,
    authPath: join(env.piAgentDir, "auth.json"),
    modelsPath,
    modelReference: () => referenceVision(config),
    // ⚠️ Réflexion du modèle de vision : propriété du MODÈLE du catalogue
    // (`llm.modeles[].thinking`), RELUE À CHAUD comme le reste.
    thinking: () => llmRouting(config).effective.vision?.thinking ?? "off",
    logger,
  });
  /** Un modèle de vision est-il sélectionné ? (relu à chaud, jamais figé) */
  const visionRepliConfigure = (): boolean => llmRouting(config).visionConfiguree;
  const heavyAvailableAtStart = availabilityAtStart.isAvailable("heavy");

  const volumes = inspectMountPoints(mountPoints(env));
  const startedAt = Date.now();

  // --- Agents d'exécution (Lot 4) : store, audit, autorité interne, port machines --
  // Ces briques sont INDÉPENDANTES de la porte GPU et du PiHost : elles
  // démarrent même en mode dégradé. ⚠️ Comme le reste du câblage, leur
  // initialisation est BEST-EFFORT : une panne du volume `state` (CA
  // inscriptible) ou du port machines ne doit PAS empêcher le gateway humain
  // de fonctionner.
  const agentsBindHost = config.getString("agents.bindHost");
  const agentsPort = config.getNumber("agents.port");
  // CA + serveur machines déclarés HORS du `try` : le rechargement À CHAUD du
  // certificat serveur (voir `config.subscribe` plus bas) doit pouvoir les voir.
  let agentCa: CertificateAuthority | undefined;
  let agentsServer: ReturnType<typeof createAgentsServer> | undefined;
  let stopAgentsCertReload: (() => void) | undefined;
  let agentsDeps: AgentsApiDeps | undefined;
  let agentExecution: AgentExecutionService | undefined;
  /**
   * ⚠️ LOT 36 (L6) : les services d'exécution PAR BOT (`botId → service`).
   * `agentExecution` reste celui du BOT DU RUN (routes, outils du host du bot du run) ;
   * cette Map porte en plus ceux des autres bots à démarrer.
   */
  let executionsAgents: ExecutionsAgentsBots<AgentExecutionService> | undefined;
  /**
   * ⚠️ LOT 36 (L7) : les workers lourds PAR BOT, construits à la demande.
   * Celui du bot de la pile est SEMÉ (réutilisé par identité) : non-régression.
   */
  let workersLourds: WorkersLourdsBots<HeavyWorker> | undefined;
  /**
   * ⚠️ LOT 36 (L8/L9) : l'ÉTAT RÉEL des bots et leur cycle de vie (démarrer /
   * arrêter UN bot). Construit après les hosts, lu par `GET /api/bots` et
   * `PATCH /api/bots/<id>/actif`.
   */
  let executionBots: ExecutionBots | undefined;
  let agentDirectory: AgentDirectoryService | undefined;
  /**
   * ⚠️ LOT 40 — UN ANNUAIRE PAR BOT (`lister_agents`/`etat_agent`). Construit
   * avec le bloc agents ; `undefined` si l'init agents a échoué (aucun outil de
   * consultation n'existe alors).
   */
  let directoriesAgents: DirectoriesAgentsBots<AgentDirectoryService> | undefined;
  /**
   * TRANSFERT de fichiers vers/depuis une machine (capacité `files`).
   * ⚠️ Créé APRÈS le stockage des fichiers (`filesStore`) : il en a besoin pour
   * déposer sur le disque de Yuki les octets récupérés.
   */
  let agentTransfers: AgentFileTransferService | undefined;
  /**
   * Références du bloc `try` agents, nécessaires au TRANSFERT de fichiers créé
   * APRÈS le stockage (`filesStore`). ⚠️ `undefined` si l'init agents a échoué :
   * dans ce cas, aucun transfert n'existe (l'outil n'est pas exposé non plus).
   */
  let agentStoreRef: AgentStore | undefined;
  let agentHubRef: AgentHub | undefined;
  let auditLogRef: AuditLog | undefined;
  /**
   * Mot de passe d'INSTANCE (haché scrypt, volume `state`) : sert au
   * déverrouillage des agents « matériel sensible ». `undefined` si le fichier
   * est illisible (on échoue FERMÉ : les agents sensibles restent verrouillés).
   */
  let instancePassword: InstancePasswordStore | undefined;
  /** Verrou des agents sensibles (état EN MÉMOIRE, jamais persisté). */
  let agentLock: AgentLockService | undefined;
  /** Arrêt des tâches périodiques du verrou (balayage). */
  let stopLockSweep: (() => void) | undefined;
  /**
   * Valeurs secrètes REÇUES À CHAUD (mot de passe d'instance, déverrouillage) :
   * elles doivent SURVIVRE à un rafraîchissement de la liste (changement de
   * config, mutation du coffre), sinon une fuite accidentelle ultérieure ne
   * serait plus masquée.
   */
  const typedSecretValues: string[] = [];
  /**
   * Mémorise une valeur secrète TRANSMISE par l'utilisateur (mot de passe
   * d'instance reçu par l'API) dans la liste PARTAGÉE des valeurs à masquer :
   * une fuite accidentelle ultérieure (log, audit) est ainsi masquée elle aussi.
   * La valeur n'est écrite NULLE PART ailleurs.
   */
  const rememberSecretValue = (value: string): void => {
    if (typeof value !== "string" || value.length < 6) return;
    if (!typedSecretValues.includes(value)) typedSecretValues.push(value);
    if (!secretValues.includes(value)) secretValues.push(value);
  };
  /** Coffre de secrets (façade). `undefined` tant que l'init agents n'a pas réussi. */
  let secretStore: SecretStore | undefined;
  /**
   * Rafraîchit la liste MUTABLE PARTAGÉE des valeurs à masquer (logger + audit) :
   * clés d'environnement, clés saisies dans /config, secrets du coffre, valeurs
   * reçues à chaud. Appelée au démarrage, à chaque changement de config ET à
   * chaque mutation du coffre.
   */
  const refreshSecretValues = (): void => {
    secretValues.splice(
      0,
      secretValues.length,
      ...collectSecretValues(),
      ...config.secretValues(),
      ...(secretStore?.values() ?? []),
      ...typedSecretValues,
    );
  };
  /** Port du registre d'agents vers le transport WS (encart de la barre latérale). */
  let agentsGateway: AgentsGatewayPort | undefined;
  try {
    // Mot de passe d'instance : SÉPARÉ des agents (nom neutre, réutilisable plus
    // tard pour un déverrouillage applicatif global). Illisible ⇒ on continue
    // sans lui mais on le DIT : aucun agent sensible ne serait déverrouillable.
    try {
      instancePassword = InstancePasswordStore.open({
        path: env.instancePasswordPath,
        logger,
      });
    } catch (error) {
      logger.error("agents.instance_password.unreadable", {
        path: env.instancePasswordPath,
        error: messageOf(error),
        hint: "Les agents « matériel sensible » resteront verrouillés : définissez un " +
          "nouveau mot de passe d'instance dans /config (ou corrigez le fichier).",
      });
    }
    const agentStore = AgentStore.open({
      path: env.agentsStorePath,
      defaults: {
        level: config.getString("agents.defaultLevel") as AgentLevel,
        // Privilège par défaut : compte normal (limite le mouvement latéral, D120).
        privilege: "normal",
      },
      logger,
      // ⚠️ VISIBILITÉ DES AGENTS (lot 35g) : le bot du RUN décide quels agents
      // sont visibles (`AgentRecord.bots`). C'est ce qui rend `store.resolve`
      // capable de refuser un identifiant forgé.
      botCourant,
      // ⚠️ PIÈGE : cocher « matériel sensible » SANS mot de passe d'instance
      // rendrait l'agent inutilisable POUR TOUJOURS ⇒ la coche est REFUSÉE.
      canMarkSensitive: () => instancePassword?.isConfigured() === true,
    });
    const auditLog = AuditLog.open({
      path: env.auditLogPath,
      maxSizeBytes: maxSizeBytesFromMb(config.getNumber("audit.maxSizeMb")),
      retentionDays: config.getNumber("audit.retentionDays"),
      // ⚠️ TROU COMBLÉ : l'audit partage la liste MUTABLE des secrets du logger
      // (clés d'env, clés saisies dans /config, secrets du coffre). Sans cela,
      // une valeur secrète présente dans une commande ou une méta d'audit serait
      // journalisée EN CLAIR (l'audit ne retombait que sur `process.env`).
      secretValues,
      logger,
    });
    agentCa = CertificateAuthority.open({
      dir: caDirectoryIn(dirname(env.agentsStorePath)),
      logger,
    });
    const pairingManager = new PairingManager({
      ca: agentCa,
      store: agentStore,
      audit: auditLog,
      logger,
    });
    // Canal d'exécution (B6) : registre des connexions vivantes + validations
    // humaines (B6bis) + service d'exécution (garde-fous D118).
    const agentHub = new AgentHub({ logger });
    // ⚠️ Références HISSÉES pour le service de TRANSFERT de fichiers, créé plus
    // bas (il a besoin du stockage des fichiers, lui-même créé après ce bloc).
    agentStoreRef = agentStore;
    agentHubRef = agentHub;
    auditLogRef = auditLog;
    const approvals = new ApprovalRegistry({ logger });
    // VERROU des agents « matériel sensible » (état EN MÉMOIRE, jamais persisté).
    // ⚠️ Il lit le store mais n'y ÉCRIT JAMAIS : un reverrouillage ne touche ni
    // le niveau ni aucune donnée de `agents.jsonl`.
    agentLock = new AgentLockService({
      store: agentStore,
      ...(instancePassword ? { password: instancePassword } : {}),
      logger,
    });
    // Un agent sensible est VERROUILLÉ au démarrage (table vide) et à chaque
    // RECONNEXION (redémarrage côté machine ⇒ nouveau cycle).
    agentLock.attachHub(agentHub);
    stopLockSweep = agentLock.startSweep();
    // Coffre de secrets CHIFFRÉ (AES-256-GCM). ⚠️ Clé maître HORS BANDE
    // (`YUKI_VAULT_KEY`) : sans elle, toute opération REFUSE (jamais de repli en
    // clair). À chaque mutation, on rafraîchit la liste partagée de redaction.
    secretStore = new SecretStore({
      path: env.secretsVaultPath,
      logger,
      onChange: () => refreshSecretValues(),
    });
    // Flux DÉDIÉ de fourniture de secret (couvre les agents SANS validation).
    const secretRequests = new SecretRequestRegistry({ logger });
    refreshSecretValues();
    // Encart agents de la barre latérale du chat : port LECTURE + bascule on/off
    // (`disabled` ⇄ niveau précédent) + abonnement aux changements. On ne
    // diffuse JAMAIS le secret : ici, un simple résumé.
    agentsGateway = {
      // ⚠️ VISIBILITÉ (lot 35g, PAR CONNEXION depuis le lot 40) : la barre
      // latérale ne reçoit QUE les agents autorisés pour le bot DE LA
      // CONVERSATION (`?b=` de la page, validé au rattachement WS) — jamais ceux
      // du bot du processus. `bots` est joint pour que l'interface applique la
      // même règle en défense supplémentaire.
      list: (botId) => {
        const bot =
          typeof botId === "string" && botId.trim() !== "" ? botId.trim() : botDuRun;
        return agentStore.listPourBot(bot).map((record) => {
          const lockStatus = agentLock?.status(record.agentId);
          return {
            agentId: record.agentId,
            name: record.name !== "" ? record.name : record.agentId,
            level: record.level,
            revoked: record.revoked,
            online: agentHub.isOnline(record.agentId),
            lastSeen: record.lastSeen,
            // État SÉPARÉ du niveau : `sensitive` = réglage, `locked` = éphémère.
            sensitive: record.sensitive === true,
            locked: lockStatus ? lockStatus.locked : false,
            bots: Array.isArray(record.bots) ? [...record.bots] : [botDuRun],
            ...(lockStatus?.remainingMs !== undefined
              ? { unlockRemainingMs: lockStatus.remainingMs }
              : {}),
          };
        });
      },
      botActif: () => botDuRun,
      setEnabled: (agentId, enabled) => {
        agentStore.setEnabled(agentId, enabled);
      },
      // Menu contextuel de l'agent : règle DIRECTEMENT le niveau (D118).
      // ⚠️ MÊME état que le on/off : `disabled` = off ; tout autre niveau = on
      // (le store mémorise le niveau pour la bascule on/off).
      setLevel: (agentId, level) => {
        agentStore.setLevel(agentId, level);
      },
      subscribe: (listener) => {
        // TROIS sources de changement : le registre (nom, niveau, révocation…),
        // le HUB (connexion / déconnexion) et le VERROU (déverrouillage et
        // reverrouillage automatique, qui ne touchent NI le store NI le hub).
        const offStore = agentStore.subscribe(listener);
        const offHub = agentHub.subscribe(listener);
        const offLock = agentLock ? agentLock.subscribe(listener) : () => undefined;
        return () => {
          offStore();
          offHub();
          offLock();
        };
      },
    };
    /**
     * ⚠️ LOT 36 (L6) — UN SERVICE PAR BOT, MÊME STORE / HUB / AUDIT / TLS.
     *
     * Ce qui est PARTAGÉ est exactement ce qui doit l'être : un seul journal
     * d'agents, une seule connexion mTLS par agent, un seul journal d'audit, un
     * seul registre d'approbations, un seul serveur 9443. Ce qui change est la
     * VISIBILITÉ : chaque service fige SON bot (`botCourant`), donc le filtre
     * `AgentRecord.bots` s'applique au bot du RUN, pas à une constante.
     */
    const creerExecution = (botId: string): AgentExecutionService =>
      new AgentExecutionService({
        store: agentStore,
        hub: agentHub,
        audit: auditLog,
        approvals,
        logger,
        // ⚠️ VISIBILITÉ (lot 35g) : 3ᵉ point de filtrage — un agent hors de la
        // liste du bot du run est refusé `agent_not_allowed`, même par un
        // identifiant forgé. ⚠️ LOT 36 (L6) : `botId` vient du service demandé
        // (un par bot), plus d'une constante figée au démarrage.
        botCourant: () => botId,
        ...(secretStore ? { secrets: secretStore } : {}),
        secretRequests,
        ...(agentLock ? { lock: agentLock } : {}),
      });
    executionsAgents = new ExecutionsAgentsBots<AgentExecutionService>({
      botDuRun,
      bots: bots.aDemarrer.map((entree) => entree.id),
      creer: creerExecution,
      logger,
    });
    agentExecution = executionsAgents.duRun;
    // Consultation des agents (extension) : LECTURE SEULE. Réutilise le même
    // store/hub/audit ; les outils sont exposés même quand l'exécution est
    // désactivée (consulter n'est pas exécuter). Le VERROU est lu ici aussi :
    // c'est ce qui fait apparaître `locked` dans `lister_agents`/`etat_agent` et
    // dans l'annuaire injecté au modèle à chaque tour.
    //
    // ⚠️ LOT 40 — UN ANNUAIRE PAR BOT. Avant, un SEUL annuaire portait
    // `botCourant = () => botDuRun` : le modèle de n'importe quel bot voyait
    // donc, via `lister_agents`/`etat_agent`, les machines autorisées pour le
    // bot de la PILE — celles qu'il n'a pas le droit d'utiliser. Le filtre
    // porte désormais sur le bot DU RUN (propriétaire du canal, bot de la
    // conversation locale). ⚠️ Le refus d'exécution (`agent_not_allowed`) est
    // INCHANGÉ : cacher ne protège rien, refuser protège.
    directoriesAgents = new DirectoriesAgentsBots<AgentDirectoryService>({
      botDuRun,
      bots: bots.aDemarrer.map((entree) => entree.id),
      creer: (botId) =>
        new AgentDirectoryService({
          store: agentStore,
          hub: agentHub,
          audit: auditLog,
          // ⚠️ VISIBILITÉ (lot 35g, par bot depuis le lot 40) :
          // `lister_agents`/`etat_agent` ne citent QUE les agents autorisés pour
          // CE bot.
          botCourant: () => botId,
          ...(agentLock ? { lock: agentLock } : {}),
          logger,
        }),
      logger,
    });
    // NON-RÉGRESSION : `agentDirectory` EST l'annuaire du bot de la pile (jamais
    // un second annuaire pour le même bot).
    agentDirectory = directoriesAgents.duRun;
    if (agentsBindHost === "0.0.0.0") {
      // ⚠️ `0.0.0.0` écoute sur TOUTES les interfaces (y compris une interface
      // publique éventuelle). Le port machines n'étant protégé que par mTLS, il
      // est préférable de le restreindre à l'interface LAN (`agents.bindHost`).
      logger.warn("agents.bind.broad", {
        bindHost: agentsBindHost,
        hint: "Restreindre `agents.bindHost` à l'adresse de l'interface LAN (ex. 10.10.1.10).",
      });
    }
    // Certificat SERVEUR : le SAN doit couvrir TOUTES les adresses par
    // lesquelles un agent peut joindre Yuki (boucle locale + `agents.bindHost`
    // concret + chaque `agents.serverName` déclaré), sinon la vérification du
    // nom d'hôte côté agent refuse la poignée de main (« certificate is valid
    // for 127.0.0.1, not 10.10.0.5 »). ⚠️ AUCUNE détection automatique : Yuki
    // tourne en conteneur, `os.networkInterfaces()` ne voit pas l'IP de l'hôte
    // — l'adresse vient de `agents.serverName`. Le certificat est régénéré si
    // le SAN en place ne couvre pas l'ensemble attendu, ⚠️ sans jamais changer
    // la clé du CA (les agents déjà appairés restent valables).
    const currentServerNames = (): ReturnType<typeof serverCertificateNames> =>
      serverCertificateNames({
        bindHost: agentsBindHost,
        serverName: config.getString("agents.serverName"),
      });
    const agentsServerNames = currentServerNames();
    const agentsServerCert = agentCa.ensureServerCertificate(agentsServerNames);
    // Diagnostic : SAN effectif + adresses d'écoute locales. ⚠️ Aucune
    // inscription automatique ; on AVERTIT si une interface locale n'est pas
    // couverte — c'est exactement le piège « certificate is valid for …,
    // not <ip> » où un agent d'un autre sous-réseau vient d'échouer.
    const localAddresses = localIpAddresses();
    logger.info("agents.server_cert", {
      dns_names: agentsServerNames.dnsNames.join(","),
      ip_addresses: agentsServerNames.ipAddresses.join(","),
      local_addresses: localAddresses.join(","),
    });
    const uncovered = uncoveredLocalAddresses(agentsServerNames, localAddresses);
    if (uncovered.length > 0) {
      logger.warn("agents.server_cert.local_addresses_uncovered", {
        addresses: uncovered.join(","),
        server_name: config.getString("agents.serverName"),
        hint:
          "Une adresse d'interface locale de la machine n'est PAS couverte par le SAN " +
          "du certificat serveur : un agent qui joint Yuki par l'une d'elles échouera " +
          "la poignée de main TLS (« x509: certificate is valid for …, not <ip> »). " +
          "Ajoutez ces adresses, séparées par des virgules, à « agents.serverName » " +
          "(onglet Agents de /config) : le certificat serveur est rechargé À CHAUD, " +
          "sans ré-appairage. ⚠️ Si Yuki tourne dans un conteneur, ces adresses " +
          "peuvent être celles du conteneur et non de l'hôte : ne les déclarez que si " +
          "vos agents joignent réellement Yuki par elles.",
      });
    }
    if (
      agentsBindHost === "0.0.0.0" &&
      config.getString("agents.serverName").trim() === ""
    ) {
      // Message HONNÊTE : sans `serverName`, le SAN ne couvre que la boucle
      // locale. Un agent qui joint Yuki par une autre adresse (IP LAN, nom DNS)
      // échouera la vérification TLS — la cause est l'absence de déclaration,
      // aucune détection automatique n'est possible depuis le conteneur.
      logger.warn("agents.server_cert.loopback_only", {
        bindHost: agentsBindHost,
        hint:
          "`agents.serverName` est vide : le certificat serveur ne couvre que la " +
          "boucle locale (localhost, 127.0.0.1, ::1). Renseignez « agents.serverName » " +
          "(onglet Agents de /config) avec l'adresse ou le nom que vos agents utilisent " +
          "pour joindre Yuki (ex. 10.10.0.5 ou yuki.lan) ; sinon ils ne pourront " +
          "valider le certificat qu'en boucle locale.",
      });
    }
    agentsServer = createAgentsServer({
      certPem: agentsServerCert.certPem,
      keyPem: agentsServerCert.keyPem,
      caCertPem: agentCa.certificatePem,
      pairing: pairingManager,
      store: agentStore,
      audit: auditLog,
      ca: agentCa,
      hub: agentHub,
      logger,
    });

    // Rechargement À CHAUD du certificat serveur : modifier `agents.serverName`
    // depuis /config régénère le SAN si nécessaire puis recharge le contexte TLS
    // du port machines (`server.setSecureContext`) SANS redémarrer le gateway.
    // ⚠️ La clé du CA n'est jamais touchée ⇒ aucun ré-appairage nécessaire.
    stopAgentsCertReload = installServerCertificateReload({
      server: agentsServer,
      bindHost: agentsBindHost,
      ca: agentCa,
      config,
      logger,
    });
    agentsDeps = {
      pairing: pairingManager,
      store: agentStore,
      logger,
      hub: agentHub,
      audit: auditLog,
      approvals,
      // Verrou « matériel sensible » : déverrouillage/reverrouillage par l'API.
      ...(agentLock ? { lock: agentLock } : {}),
      // Toute valeur reçue (mot de passe) rejoint la liste des valeurs masquées.
      onSecretSeen: rememberSecretValue,
    };
    // Taille RÉELLE de l'annuaire au démarrage (observabilité d'exploitation) :
    // permet de retrouver dans les logs combien d'agents Yuki connaît — utile
    // pour diagnostiquer PLUS TARD un écart éventuel store ↔ runtime.
    logger.info("agents.ready", {
      ca_fingerprint: agentCa.fingerprint,
      store: env.agentsStorePath,
      audit: env.auditLogPath,
      store_agents: agentStore.size,
      store_agents_active: agentStore.list().filter((record) => !record.revoked).length,
    });
  } catch (error) {
    logger.error("agents.init.failed", { error: messageOf(error) });
  }

  // --- Voix TTS (Lot 7) : registre + client du moteur `audio.cpp` -----------
  // Le registre vit sur le volume dédié `yuki-voices` ; il ne dépend PAS du
  // service `tts` (la liste reste disponible même si le moteur est absent).
  // Le client n'est PAS câblé dans le flux de conversation (lot suivant).
  const voiceStore = new VoiceStore({ dir: env.voicesDir });
  const audioCpp = new AudioCppClient({
    baseUrl: config.getString("tts.baseUrl"),
    timeoutMs: config.getNumber("tts.timeoutMs"),
    logger,
  });

  // Chemin du volume des voix TEL QUE VU PAR LE CONTENEUR DU MOTEUR.
  // Le moteur `audio.cpp` est un processus SÉPARÉ qui monte `yuki-voices` en
  // lecture seule : le `refAudio` du registre est RELATIF (`presets/<id>.wav`,
  // `cloned/<id>.wav`) et n'a donc aucun sens pour lui. On construit un chemin
  // ABSOLU à partir du montage configuré (`YUKI_MOUNT_VOICES`, défaut
  // `/voices`) — chemin explicite, et non la constante implicite de l'adaptateur.
  // ⚠️ Les variantes Compose livrées montent le volume sur `/voices` côté
  // gateway COMME côté moteur ; si ces deux points de montage divergent, il faut
  // un champ de config dédié (voir `docs/lot8.md`, décision à confirmer).
  const voiceBaseDir = env.mountPoints.voices;

  /**
   * Sonde d'état du moteur (Lot 8). Cache court + rafraîchissement en tâche de
   * fond : `/health` n'attend JAMAIS la sonde (voir `TtsDiagnostics`).
   */
  const ttsDiagnostics = new TtsDiagnostics(
    {
      enabled: () => isTtsEnabled(config),
      engine: () => config.getString("tts.engine"),
      baseUrl: () => config.getString("tts.baseUrl"),
    },
    {
      timeoutMs: TTS_PROBE_TIMEOUT_MS,
      ttlMs: TTS_PROBE_CACHE_TTL_MS,
      logger,
    },
  );

  /** Point UNIQUE d'appel du moteur pour la synthèse (aperçu + test). */
  const synthesize = async (
    text: string,
    voice: Voice | null,
  ): Promise<{ contentType: string; bytes: Buffer; voiceRef: string | null }> => {
    // Garde-fou AVANT l'appel : un `refAudio` absent du volume produirait côté
    // moteur une erreur opaque (« requires speaker reference audio ») ; on
    // échoue ici, avec un message qui nomme le fichier manquant.
    voiceStore.assertSample(voice);
    const result = await audioCpp.synthesizeBuffer({
      voice,
      text,
      options: readTtsOptions(config),
      engine: config.getString("tts.engine"),
      // `voice_ref` = `<montage moteur>/<refAudio>` (absolu, cf. ci-dessus).
      voiceBaseDir,
    });
    return {
      contentType: result.contentType ?? "audio/wav",
      bytes: result.bytes,
      // Lu dans le corps RÉELLEMENT envoyé : le diagnostic ne peut pas mentir.
      voiceRef: voiceRefOf(result.request.body),
    };
  };

  /**
   * Synthétiseur du pipeline : même garde-fou de référence que `synthesize`
   * (aperçu + test), appliqué une fois par segment, avant tout appel moteur.
   */
  const segmentSynthesizerRaw = createAudioCppSynthesizer(audioCpp, { voiceBaseDir });
  const segmentSynthesizer: SegmentSynthesizer = async (request) => {
    voiceStore.assertSample(request.voice);
    return segmentSynthesizerRaw(request);
  };

  const voicesDeps: VoiceApiDeps = {
    store: voiceStore,
    logger,
    config: {
      getString: (path) => config.getString(path),
      update: (patch) => config.update(patch),
    },
    tts: {
      synthesizePreview: (voice) => synthesize(DEFAULT_TTS_TEST_TEXT, voice),
    },
  };

  // --- Configuration STRUCTURÉE du moteur `audio.cpp` (Lot 9, étape 1) -------
  // Le gateway monte le dossier de configuration du moteur en `rw`
  // (`YUKI_TTS_CONFIG_DIR`, défaut `/data/tts-config`) et le dossier des modèles
  // en `rw` (`/models`, lecture + écriture des futurs téléchargements, rangés par
  // convention dans `<models>/downloads`). Le moteur, lui, lit `/config/server.json`
  // et les modèles sous `/models` (monté `ro`).
  const engineConfigStore = new EngineConfigStore({
    configDir: env.ttsEngineConfigDir,
    engineConfigDir: env.ttsEngineConfigMountDir,
    modelsDir: env.mountPoints.models,
    engineModelsDir: env.ttsEngineModelsDir,
  });
  const engineCapabilities = new EngineCapabilitiesProbe(() =>
    config.getString("tts.baseUrl"),
  );
  const engineConfigPort: EngineConfigPort = {
    report: () => engineConfigStore.report(),
    applyPatch: (patch) => engineConfigStore.applyPatch(patch),
    revert: () => engineConfigStore.revert(),
    capabilities: () => engineCapabilities.probe(),
  };

  // --- Téléchargement des modèles (Lot 9, étape 2) ---------------------------
  // Registre DURABLE (volume `state`) : survit au redémarrage du gateway ; au
  // démarrage, une tâche non terminale devient `interrupted`. Le catalogue est
  // FERMÉ côté serveur (`src/tts/catalog-data.ts`) : aucune URL du client.
  const ttsDownloads = new TtsDownloadManager({
    registryPath: join(env.mountPoints.state, "tts-downloads.json"),
    modelsDir: env.mountPoints.models,
    engineModelsDir: env.ttsEngineModelsDir,
    logger,
  });

  const ttsDeps: TtsApiDeps = {
    config: {
      getString: (path) => config.getString(path),
      getNumber: (path) => config.getNumber(path),
    },
    logger,
    voices: { get: (id) => voiceStore.resolveVoice(id).voice },
    diagnostics: ttsDiagnostics,
    modelsDir: env.mountPoints.models,
    synth: { synthesize: ({ text, voice }) => synthesize(text, voice) },
    engineConfig: engineConfigPort,
    downloads: ttsDownloads,
  };

  logger.info("tts.voices.ready", {
    enabled: isTtsEnabled(config),
    engine: config.getString("tts.engine"),
    baseUrl: config.getString("tts.baseUrl"),
    voicesDir: env.voicesDir,
    voices: voiceStore.list().length,
  });

  // --- Notifications : clés VAPID + abonnements + service (PWA + Web Push) ---
  // ⚠️ La clé PRIVÉE VAPID est générée une seule fois, stockée en 0600 sur le
  // volume `state`, jamais exposée ; on l'ajoute à la liste MUTABLE des secrets
  // du logger pour qu'elle ne puisse pas fuiter dans un journal. L'initialisation
  // est BEST-EFFORT : une panne du volume `state` ne doit pas empêcher le gateway
  // humain de démarrer (les routes `/api/push/**` retombent alors en 404).
  let pushService: PushService | undefined;
  let pushDeps: PushApiDeps | undefined;
  try {
    const vapid = loadOrCreateVapidKeys(env.pushVapidPath, logger);
    if (vapid.created) {
      logger.info("push.vapid.created", { path: vapid.path });
    }
    // La clé privée est un SECRET : masquée partout dans les journaux.
    secretValues.push(vapid.keys.privateKey);
    const pushStore = new PushSubscriptionStore({
      path: env.pushSubscriptionsPath,
      logger,
    });
    const sender = createPushSender({
      keys: vapid.keys,
      subject: () => config.getString("push.contact"),
      logger,
    });
    pushService = createPushService({
      store: pushStore,
      publicKey: vapid.keys.publicKey,
      logger,
      enabled: () => config.getString("push.enabled") === "on",
      // Présence des clients connectés : le transport la déclare, le service
      // décide (jamais l'inverse). Absent ⇒ aucune présence connue ⇒ on notifie.
      presence: () => transport?.presenceView?.() ?? [],
      send: (subscription, payload) => sender.send(subscription, payload),
    });
    pushDeps = {
      store: pushStore,
      logger,
      enabled: () => config.getString("push.enabled") === "on",
      publicKey: vapid.keys.publicKey,
    };
    logger.info("push.ready", {
      enabled: config.getString("push.enabled") === "on",
      devices: pushStore.size,
      vapid: env.pushVapidPath,
      subscriptions: env.pushSubscriptionsPath,
    });
  } catch (error) {
    logger.error("push.init.failed", { error: messageOf(error) });
  }

  // --- Personnalité de Yuki (base du prompt, éditable/versionnée) -----------
  // Fichier SÉPARÉ du prompt système de sûreté, sur le volume `state`. Le store
  // est créé AVANT la porte GPU : l'API `GET/PUT /api/self/personality` reste
  // disponible en mode dégradé, comme la configuration.
  const personalityStore = new PersonalityStore({
    path: env.personalityPath,
    logger,
  });
  logger.info("personality.ready", {
    path: personalityStore.filePath,
    history: personalityStore.historyPath,
    journal: personalityStore.journalFilePath,
    chars: personalityStore.read().chars,
  });
  // ⚠️ UNE SEULE PERSONNALITÉ (décision utilisateur du 2026-11-14) : la clé
  // `prompts.personnalite` est LA source ; le fichier `personality.md` n'est plus
  // injecté dans le prompt, il ne sert qu'à AMORCER cette clé quand elle n'a pas
  // été renseignée. La garde d'antan « deux sources » (qui se contentait de
  // journaliser la contradiction) est donc RETIRÉE : il n'y a plus deux sources.
  // La reprise du fichier et son éventuel « ignoré » sont dits PAR BOT au moment
  // de la composition (`src/bots/personnalite-bot.ts` :
  // `personality.amorcee_depuis_fichier` / `personality.fichier_ignore`).

  // --- Règles strictes de Yuki (consignes posées par l'utilisateur) ---------
  // Fichier SÉPARÉ (voisin de personality.md), édité UNIQUEMENT par
  // l'utilisateur ; Yuki ne peut pas les modifier. Comme la personnalité, le
  // store est créé AVANT la porte GPU : l'API `/api/self/rules` reste
  // disponible en mode dégradé.
  const rulesStore = new RulesStore({
    path: env.rulesPath,
    logger,
  });
  logger.info("rules.ready", {
    path: rulesStore.filePath,
    history: rulesStore.historyPath,
    journal: rulesStore.journalFilePath,
    chars: rulesStore.read().chars,
  });

  /**
   * ⚠️ LOT 35j — REGISTRE DES BOTS, suivi VIVANT.
   *
   * C'est LE MÊME objet que celui passé aux routes d'administration
   * (`config.bots`) : quand une route crée, renomme ou supprime un bot, elle
   * remplace `registre` ici. La résolution des déclencheurs (`SourcesParBot`) le
   * relit donc à chaque webhook — un bot désactivé ne réveille plus rien, sans
   * redémarrage.
   */
  const botsAdmin: {
    registre: RegistreBots | null;
    stateDir: string;
    piSessionsDir: string;
    retirerDesListesDAgents: (botId: string) => number;
    /**
     * ⚠️ LOT 36 (L8) : l'état RÉEL et le cycle de vie. Posé APRÈS la
     * construction des hosts (deps MUTABLES, comme le registre).
     */
    execution?: ExecutionBots;
  } = {
    registre: bots.registre,
    stateDir: env.mountPoints.state,
    piSessionsDir: env.piSessionsDir,
    retirerDesListesDAgents: (botId: string) =>
      agentStoreRef ? agentStoreRef.retirerBotDesListes(botId).length : 0,
  };

  /**
   * ⚠️ LOT 35j — SOURCES PAR BOT : résolution `jeton → bot propriétaire → ses
   * sources` (voir `src/sources/par-bot.ts`). Construit TÔT (avant les routes),
   * mais ses piles ne s'ouvrent qu'à la demande : la pile du bot ACTIF est
   * enregistrée juste après sa construction, les autres le sont au premier accès.
   */
  /**
   * ⚠️ AUDIT 2026-11-20 (③) — ÉTAT RÉEL DES HOSTS, lu par le balayeur.
   *
   * Avant ce correctif, `SourcesParBot` filtrait les cibles sur `aDemarrer`, une liste
   * FIGÉE au démarrage : un bot activé depuis l'interface (`POST /api/bots/<id>/actif`,
   * `src/gateway/routes/config.ts`) répondait en chat, mais ses tâches planifiées ne
   * tiraient JAMAIS — jusqu'au redémarrage, en silence.
   *
   * ⚠️ La valeur est posée APRÈS la construction des hosts (`HostsBots`) ; d'ici là seul
   * le bot de la PILE tourne (c'est `main()` qui le démarre).
   */
  let hostEstDemarre: (botId: string) => boolean = (botId) => botId === botDuRun;

  const sourcesParBot = new SourcesParBot({
    envInstance: bots.envInstance,
    mode: bots.mode as ModeBots,
    registre: () => botsAdmin.registre,
    ...(secretStore ? { coffre: secretStore } : {}),
    // ⚠️ LOT 36 (L3-c) — QUI TOURNE, décidé au démarrage (L1) : le balayeur ne voit
    // qu'UNE cible par bot à démarrer, jamais une par bot du REGISTRE. Tous les
    // bots `actif: true` démarrent (plus de plafond).
    // ⚠️ AUDIT 2026-11-20 (③) : cette décision reste la liste de REFUS (un bot éteint
    // n'y est pas), mais l'état RÉEL (`estDemarre`) la recoupe à chaque tick.
    demarrage: () => ({
      aDemarrer: bots.aDemarrer.map((entree) => entree.id),
    }),
    // ⚠️ Un bot ACTIVÉ À CHAUD entre dans le balayage au tick suivant ; un bot ARRÊTÉ
    // en sort au tick suivant (comportement conservé, des deux côtés).
    estDemarre: (botId) => hostEstDemarre(botId),
    logger,
  });

  // --- SOURCES : programmes extérieurs qui réveillent Yuki -------------------
  // ⚠️ Deux fichiers JSON DÉDIÉS du volume `state`, JAMAIS dans `config.json`
  // (la configuration n'accepte qu'un patch PLAT de scalaires) :
  //   - `sources.json`       : les déclencheurs, modèle **v2** (`visibilite`,
  //     `declencheur`, `destination`…). Un fichier v1 est migré en `visible`
  //     après sauvegarde `sources.json.v1.bak` (voir `src/sources/store.ts`) ;
  //   - `sources-inbox.json` : la boîte « Notifications » (≤ 200 entrées, refus
  //     explicite au-delà) + la mémoire d'idempotence `(source, id)` de 7 jours.
  // Plus un JOURNAL append-only (`declencheurs-journal.jsonl`) : la seule trace
  // des contenus reçus par un déclencheur SILENCIEUX (jamais dans l'UI).
  // Le service est créé AVANT la porte GPU : gérer une source et lire la boîte ne
  // demandent aucun modèle (le host est branché plus bas par `setWaker`).
  const sourcesStore = new SourcesStore({ path: env.sourcesStorePath, logger });
  const sourcesInbox = new SourcesInbox({ path: env.sourcesInboxPath, logger });
  const declencheursJournal = DeclencheurJournal.open({
    path: env.declencheursJournalPath,
    logger,
  });
  // --- PRÉ-AUTORISATIONS (lot 26, lot 4/4) ------------------------------------
  // ⚠️ Fichier DÉDIÉ du volume `state` (`preautorisations.json`) : ce qu'un
  // DÉCLENCHEUR peut exécuter SANS validation humaine. Il écrit ses
  // consommations dans le JOURNAL des déclencheurs (créé juste au-dessus), ce qui
  // explique qu'il soit construit APRÈS le service d'exécution et branché par
  // `setPreAutorisations` (comme `setWaker`).
  const preAutorisationsStore = new PreAutorisationStore({
    path: env.preAutorisationsPath,
    logger,
    journal: declencheursJournal,
    // ⚠️ LOT 35j — le registre SAIT à quel bot il appartient (le fichier l'est déjà,
    // par son chemin) et refuse de consommer pour un agent que ce bot ne voit pas
    // (`AgentRecord.bots`). Le bot vient du DÉMARRAGE, jamais d'une demande.
    botId: botDuRun,
    agentAutorise: filtreAgentVisible(agentStoreRef, botDuRun, agentAutorisePourBot),
  });
  // ⚠️ LOT 35j — la consommation suit le BOT DU RUN : chaque bot a SON registre
  // (`preautorisations.json` sous sa racine). Le port ne consulte donc JAMAIS le
  // fichier d'un autre bot, et le bot ne vient pas du client.
  // ⚠️ LOT 36 (L6) : le port est branché sur CHAQUE service de bot — sinon les
  // pré-autorisations d'un bot secondaire ne seraient jamais consommées (ses
  // déclencheurs refuseraient leurs propres pré-autorisations).
  const portPreAutos = portPreAutorisations(sourcesParBot, botCourant);
  if (executionsAgents !== undefined) {
    // ⚠️ LOT 36 (L11) — UN PORT PAR BOT : chaque service d'exécution consomme
    // dans le registre de SON bot (`<state>/bots/<bot>/preautorisations.json`).
    // Le bot de la PILE garde le port historique, par identité.
    brancherPreAutorisationsParBot(executionsAgents, (botId) =>
      botId === botDuRun ? portPreAutos : portPreAutorisations(sourcesParBot, () => botId),
    );
  } else {
    // Mode dégradé (le service d'exécution n'a pas démarré) : rien à brancher.
    agentExecution?.setPreAutorisations(portPreAutos);
  }
  logger.info("agents.preautorisations.ready", {
    path: env.preAutorisationsPath,
    preautorisations: preAutorisationsStore.size,
  });

  const sourcesService = new SourcesService({
    store: sourcesStore,
    inbox: sourcesInbox,
    journal: declencheursJournal,
    logger,
    // ⚠️ Propriétaire de ce service : sert à NOMMER le bot dans un message
    // d'outils manquants (« le bot « yuki » n'a pas la capacité « libraire » »).
    botId: botDuRun,
    // ⚠️ ALLOWLIST du run DIFFÉRÉ, relue À CHAQUE EXÉCUTION : si les outils du
    // libraire manquent, la tâche le SAIT avant de travailler et son échec NOMME
    // l'outil manquant (2026-11-16). Flèche (et non valeur) : `outilsDifferesDuBot`
    // est définie plus bas — elle lit le registre et les ports du démarrage.
    outilsDifferes: () => outilsDifferesDuBot(botDuRun),
    // Le coffre porte les JETONS, jamais le fichier JSON.
    // ⚠️ LOT 35j — nom PROPRE AU BOT (`YUKI_SOURCE_<BOT>__<NOM>`) : c'est lui qui
    // dit à quel bot appartient le jeton. Pour `yuki`, l'ancien nom
    // (`YUKI_SOURCE_<NOM>`) reste accepté — les webhooks déjà distribués continuent
    // de fonctionner, et aucun secret existant n'est réécrit.
    ...(secretStore ? { tokens: secretStore } : {}),
    secretNames: (nom) => nomsSecretsSource(botDuRun, nom),
    // Borne d'injection du bloc `<sources>` : relue à chaud (`apply: hot`).
    promptTotalChars: () => config.getNumber("sources.promptTotalChars"),
    // « notifier » : Web Push à l'appareil. Le CONTENU n'est jamais recopié dans
    // la notification (on annonce du nouveau, on ne diffuse pas la donnée).
    notify: (event) => {
      if (!pushService) return;
      void pushService
        .notify({ kind: "source", ...(event.titre ? { detail: event.titre } : {}) })
        .catch((error: unknown) => {
          logger.warn("sources.notify.failed", { source: event.source, error: messageOf(error) });
        });
    },
  });
  logger.info("sources.ready", {
    store: env.sourcesStorePath,
    inbox: env.sourcesInboxPath,
    journal: env.declencheursJournalPath,
    sources: sourcesStore.size,
    entries: sourcesInbox.size,
  });

  /** Balayage périodique de la RÉTENTION du volume `state` (voir plus bas). */
  let filesPurgeTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * ⚠️ MOTEUR HORLOGE (lot 2) : le balayeur des déclencheurs `planning`.
   * Créé quand le host est prêt (voir plus bas), arrêté à l'arrêt gracieux.
   * ⚠️ LOT 35j : c'est `BalayeurBots` (UN SEUL `setInterval`, un
   * `DeclencheurBalayeur` interne par bot jamais démarré) — pas un balayeur par
   * bot, encore moins un minuteur par bot.
   */
  let declencheursBalayeur: BalayeurBots | undefined;
  /**
   * Consolidation HEBDOMADAIRE de la mémoire (lot 29) : déclenchée par le
   * balayeur existant, jamais par un second `setInterval`.
   * ⚠️ LOT 35i : c'est la passe du bot ACTIF (celle qu'affiche `/api/memory`) ;
   * l'ordonnanceur `consolidationBots` la déclenche AVEC celles des autres bots,
   * une par une.
   */
  let consolidationHebdo: ConsolidationHebdo | undefined;
  /**
   * ⚠️ LOT 35i — ORDONNANCEUR multi-bots : une passe à la fois, curseur persisté
   * (`dernierBotConsolide`), reprise au tick suivant. Aucun minuteur nouveau.
   */
  let consolidationBots: ConsolidationBots | undefined;
  /** Stores mémoire des bots consolidés (fermés à l'arrêt gracieux). */
  let fabriqueMemoireBots: FabriqueMemoireBots | undefined;
  /**
   * ⚠️ LOT 36 (L11) — les SERVICES de mémoire PAR BOT (`botId → MemoryService`),
   * adossés aux stores de chaque bot. `memoryService` reste celui de la PILE.
   */
  let servicesMemoire: ServicesMemoireBots<MemoryService> | undefined;
  /**
   * ⚠️ MÉMOIRE PAR BOT côté API (`/api/bots/<id>/memory…`) : rend le port
   * d'administration DU BOT demandé, ou `undefined` s'il n'existe pas (404 nommé,
   * jamais un repli sur la mémoire de la pile).
   */
  let portMemoireBot:
    | ((botId: string) => MemoryBotAdmin | undefined)
    | undefined;

  // --- Fichiers échangés (l'utilisateur → Yuki, Yuki → l'utilisateur) -------
  // ⚠️ Créé AVANT la porte GPU : le dépôt et le téléchargement restent
  // disponibles même en mode dégradé (aucun modèle requis pour stocker un
  // fichier). Les BORNES (plafond par fichier, rétention, borne d'injection) sont
  // relues dans la configuration À CHAQUE opération : un changement dans `/config`
  // s'applique sans redémarrage.
  const filesStore = new FilesStore({
    dir: env.filesDir,
    logger,
    maxBytes: () => config.getNumber("files.maxFileBytes"),
    retentionDays: () => config.getNumber("files.retentionDays"),
  });
  filesStore.ensureLayout();
  // --- AVATAR de Yuki ---------------------------------------------------------
  // ⚠️ PERSISTANT et HORS du magasin de fichiers : `filesStore` purge réellement
  // (rétention de 30 jours par défaut), une image de marque ne doit pas subir
  // cette règle. `state/avatar/` ne connaît donc AUCUNE expiration.
  const avatarStore = new AvatarStore({ dir: env.avatarDir });
  // Purge RÉELLE au démarrage : un fichier expiré pendant l'arrêt est supprimé
  // avec son analyse (le plafond ne sert à rien si l'expiré reste).
  const purgedFilesAtStart = filesStore.purgeExpired();
  const filesService = createFilesService({
    store: filesStore,
    logger,
    maxAttachments: () => config.getNumber("files.maxAttachments"),
    promptChars: () => config.getNumber("files.promptChars"),
    promptTotalChars: () => config.getNumber("files.promptTotalChars"),
    // ⚠️ Plafond des images TRANSMISES AU MODÈLE : lu À CHAQUE message (apply:
    // hot). Sans ce branchement, le réglage serait mort — et une image de 40 Mo
    // partirait en base64 sur le fil.
    imageMaxBytes: () => config.getNumber("files.imageMaxBytes"),
    // ⚠️ PLAFOND EN OCTETS TRANSMIS (base64 ×1,33) : c'est LUI que le fournisseur
    // compte, et c'est lui qui manquait (`500 « request entity too large »`).
    imageMaxWireBytes: () => config.getNumber("files.imageMaxWireBytes"),
    // ⚠️ RÉDUCTION À LA VOLÉE (`resizeImage` du SDK, Photon/WASM) : l'original
    // stocké n'est jamais touché, la version réduite est éphémère. Sans ce
    // branchement, aucune image hors bornes ne pourrait être réduite (elle serait
    // refusée) : le chemin de vision ne serait pas complet.
    imageResizer: sdkVisionImageResizer,
  });
  // Balayage périodique : la rétention est une BORNE DE DISQUE, pas une promesse.
  // ⚠️ Le MÊME balayage purge les pièces jointes, les images générées et les
  // captures du libraire (voir `purgeStateVolume`) : un seul réglage, une seule
  // passe ⇒ impossible qu'un type survive au réglage d'un autre.
  filesPurgeTimer = setInterval(purgeStateVolume, FILES_PURGE_INTERVAL_MS);
  filesPurgeTimer.unref?.();
  // --- TRANSFERT de fichiers vers/depuis une machine appairée (capacité `files`)
  // ⚠️ Négocié par CAPACITÉ, jamais par un bump de `proto.Version` (un incrément
  // ferait refuser TOUS les agents déployés, `proto/codec.go`). Les trois bornes
  // sont RELUES à chaque transfert (`apply: hot`). Registre persistant sur le
  // volume `state` : il survit à un redémarrage du gateway, qui marque alors
  // toute entrée `in_progress` comme `interrupted` (jamais un succès partiel).
  if (agentExecution && agentStoreRef && agentHubRef && auditLogRef) {
    try {
      agentTransfers = new AgentFileTransferService({
        store: agentStoreRef!,
        hub: agentHubRef!,
        audit: auditLogRef!,
        logger,
        files: filesStore,
        // ⚠️ VISION : l'image d'un fichier récupéré est préparée par le MÊME
        // service que les pièces jointes d'un message (bornes de vision, refus
        // explicite, réduction éphémère). C'est ce qui permet à
        // `recuperer_fichier` de MONTRER l'image au modèle au lieu de la
        // seulement déposer sur disque.
        prepareImages: (files) => filesService.prepareImages(files),
        registryPath: env.agentTransfersPath,
        limits: {
          maxBytes: () => config.getNumber("files.agentMaxBytes"),
          chunkBytes: () => config.getNumber("files.agentChunkBytes"),
          timeoutMs: () => config.getNumber("files.agentTimeoutMs"),
        },
        // ⚠️ MÊME garde-fou PAR AGENT (D118) que toute action : aucun second
        // mécanisme de validation.
        authorize: (request) =>
          agentExecution!.authorizeTransfer(request.agentId, request.command, {
            origin: request.origin,
            ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
          }),
      });
      logger.info("agents.transfers.ready", {
        registry: env.agentTransfersPath,
        maxBytes: config.getNumber("files.agentMaxBytes"),
        chunkBytes: config.getNumber("files.agentChunkBytes"),
        timeoutMs: config.getNumber("files.agentTimeoutMs"),
      });
    } catch (error) {
      logger.warn("agents.transfers.init_failed", { error: messageOf(error) });
      agentTransfers = undefined;
    }
  }
  logger.info("files.ready", {
    dir: env.filesDir,
    purged: purgedFilesAtStart,
    retentionDays: config.getNumber("files.retentionDays"),
    maxFileBytes: config.getNumber("files.maxFileBytes"),
    imageMaxBytes: config.getNumber("files.imageMaxBytes"),
    imageMaxWireBytes: config.getNumber("files.imageMaxWireBytes"),
    promptChars: config.getNumber("files.promptChars"),
    promptTotalChars: config.getNumber("files.promptTotalChars"),
  });

  // --- Images générées (serveur ComfyUI) ------------------------------------
  // ⚠️ Ces briques ne dépendent NI de la porte GPU NI du PiHost : le stockage,
  // le client HTTP et le générateur existent même en mode dégradé, ce qui permet
  // d'importer des workflows et de tester la connexion depuis `/config` avant que
  // la conversation ne fonctionne.
  //
  // - les WORKFLOWS vivent dans un fichier SÉPARÉ du volume `state` (un graphe
  //   pèse des dizaines de Ko : jamais dans `config.json`) ;
  // - les IMAGES vivent dans `${state}/comfy/images` et sont servies en
  //   SAME-ORIGIN (`/images/<id>.<ext>`) : la CSP n'est pas élargie ;
  // - l'URL et la CLÉ du serveur sont relues À CHAQUE appel (aucun redémarrage).
  const comfyWorkflows = new ComfyWorkflowStore({
    path: env.comfyWorkflowsPath,
    logger,
  });
  const comfyImages = new GeneratedImagesStore({
    dir: env.comfyImagesDir,
    logger,
    // ⚠️ MÊME réglage que les pièces jointes (`files.retentionDays`) : pas de 2ᵉ
    // réglage de rétention pour les images. Relu à chaque dépôt ⇒ un changement
    // dans `/config` s'applique à la génération suivante, sans redémarrage.
    retentionDays: () => config.getNumber("files.retentionDays"),
  });
  comfyImages.ensureLayout();
  // Purge RÉELLE au démarrage : une image expirée pendant l'arrêt est supprimée
  // (une rétention sans purge au démarrage laisserait le disque se remplir).
  const purgedImagesAtStart = comfyImages.purgeExpired();
  const comfyClient = new ComfyClient({
    config: () => ({
      baseUrl: config.getString("images.baseUrl"),
      apiKey: config.getString("images.apiKey"),
    }),
    logger,
    // ⚠️ PLAFOND DE SÉCURITÉ de la génération, réglable à chaud (10 s à 2 h,
    // 1 h par défaut) : ce n'est PAS le mécanisme d'arrêt — le client demande
    // à ComfyUI l'état de sa file (`GET /queue`) et attend tant que le serveur
    // dit qu'il travaille (une vidéo de 10 min passe donc). Un travail qui
    // DISPARAÎT de la file sans résultat est constaté en 30 s, pas au plafond.
    generationTimeoutMs: () => config.getNumber("images.timeoutMs"),
  });
  const comfyGenerator = createComfyGenerator({
    client: comfyClient,
    workflows: comfyWorkflows,
    images: comfyImages,
    sizes: () => ({
      width: config.getNumber("images.width"),
      height: config.getNumber("images.height"),
    }),
    logger,
  });
  logger.info("comfy.ready", {
    workflows: comfyWorkflows.size,
    imagesDir: env.comfyImagesDir,
    purged: purgedImagesAtStart,
    retentionDays: config.getNumber("files.retentionDays"),
    configured: config.getString("images.baseUrl").trim() !== "",
  });

  /**
   * COPIE d'une image générée dans le store des FICHIERS de la conversation.
   *
   * ⚠️ POURQUOI : sans elle, une image générée n'existe que dans le store des
   * images (`/images/<id>.<ext>`) — que `lister_fichiers`, `lire_fichier` et
   * `deposer_fichier` ne résolvent PAS (ils n'acceptent que les identifiants du
   * store des fichiers). Le parcours « générer → lister → lire → déposer »
   * restait donc cassé.
   *
   * ⚠️ DEUX COPIES, DEUX PURGES ? Les deux fiches suivent le MÊME réglage
   * (`files.retentionDays`) et la MÊME règle (`files/retention.ts`), mais elles
   * expirent SÉPARÉMENT : la copie de la conversation fait foi pour l'usage
   * « fichier de la conversation » (lister/lire/déposer), l'image du store Comfy
   * fait foi pour l'affichage dans le fil. Une copie expirée est refaite si
   * l'image est régénérée/copiée à nouveau (la déduplication ne s'applique qu'à
   * une copie encore valable).
   */
  const generatedImageFiles = createGeneratedImageFiles({
    files: filesStore,
    images: comfyImages,
    logger,
  });

  /**
   * Balayage UNIQUE de la rétention du volume `state` : pièces jointes, images
   * générées par ComfyUI et captures du libraire.
   *
   * ⚠️ PIÈGE ④ : une rétention sans balayage ne purge rien — un fichier que
   * personne ne relit resterait indéfiniment. Les trois stores partagent le MÊME
   * réglage (`files.retentionDays`), la MÊME règle de calcul
   * (`src/files/retention.ts`) et la MÊME passe périodique.
   *
   * Déclaré en FONCTION (hissée) : le balayage est posé AVANT la création des
   * stores d'images et de captures, mais ne les lit qu'à l'exécution.
   */
  function purgeStateVolume(): void {
    try {
      filesStore.purgeExpired();
    } catch (error) {
      logger.warn("files.purge.failed", { error: messageOf(error) });
    }
    try {
      comfyImages.purgeExpired();
    } catch (error) {
      logger.warn("comfy.image.purge.failed", { error: messageOf(error) });
    }
    try {
      librarianShots?.purgeExpired();
    } catch (error) {
      logger.warn("librarian.shot.purge.failed", { error: messageOf(error) });
    }
  }

  // --- Jobs, délégation, PiHost (uniquement si la porte est passée) ---------
  let piStatus: "starting" | "ready" | "error" = "starting";
  let sessionsCount = 0;
  let activeRuns = 0;
  let host: PiHost | undefined;
  /**
   * ⚠️ LOT 36 (L3-d) : les `PiHost` PAR BOT. `host` reste le PRINCIPAL (routes
   * d'instance, `getSubsystems`, transport WS) ; cette Map porte en plus les
   * hosts des autres bots à DÉMARRER (L1), qui démarrent et s'arrêtent avec
   * l'instance. Aucun message n'y est encore routé (c'est L4).
   */
  let hostsBots: HostsBots<PiHost> | undefined;
  /**
   * Host d'un bot, pour la PUBLICATION d'un envoi programmé (lot 36, L5).
   *
   * ⚠️ Aucun repli vers le bot du run pour un bot secondaire : publier dans les
   * sessions d'un autre bot serait pire qu'un échec dit. Le bot de la pile garde
   * `host` (mode mono inclus).
   */
  const hostDuBot = (botId: string): PiHost | undefined =>
    botId === botDuRun ? host : hostsBots?.pourDemarre(botId);
  let memoryService: MemoryService | undefined;
  let heritageStore: HeritageStore | undefined;
  let conversationArchive: ConversationArchiveStore | undefined;
  let librarianShots: LibrarianShotsStore | undefined;
  /**
   * Ports du LIBRAIRE pour un run DISTANT (posés quand la porte GPU est passée).
   *
   * ⚠️ Pourquoi un porteur MUTABLE plutôt que la valeur au démarrage : le run
   * distant construit ses outils à CHAQUE réponse, et le client d'archivage est
   * créé DANS le bloc de la porte GPU (const local). Le run lit donc ce porteur
   * au moment de la réponse, jamais à la construction du générateur.
   */
  let remoteLibrarian: RemoteRunLibrarianPorts | undefined;
  /**
   * Ports du LIBRAIRE pour un run DIFFÉRÉ (job lourd : tâche planifiée, étape de
   * chaîne, déclencheur, `delegate`).
   *
   * ⚠️ MÊMES ports que le host local, SANS la capture (`capture_libraire` reste
   * au rôle léger) et sans émission vers l'interface : un job n'alimente aucune
   * UI, son rapport est son canal de sortie.
   *
   * ⚠️ Mutable pour la même raison que `remoteLibrarian` : le client et
   * l'archivage sont créés DANS le bloc de la porte GPU, donc APRÈS la fabrique
   * des workers lourds. Le worker lit ce porteur À CHAQUE JOB.
   */
  let librarianDifferes: HeavyLibrarianPorts | undefined;
  /** Bus de diffusion des images générées (posé quand le transport démarre). */
  let imagesGateway: ImagesGatewayPort | undefined;
  let transport: Transport | undefined;
  let delegation: DelegationService | undefined;
  /**
   * ⚠️ LOT 36 (L11) — LES PORTS DE DÉLÉGATION PAR BOT.
   *
   * Un seul service, une seule file (`delegation.maxConcurrent`/`maxQueue`), un
   * seul `JobStore` — mais un PORT par bot : c'est lui qui pose
   * `JobRecord.botId`, donc le worker, le réveil et les pré-autorisations.
   *
   * ⚠️ Mémoïsé : deux appels pour le même bot rendent le MÊME objet (identité
   * stable, host non reconstruit). Le bot de la PILE garde le service BRUT
   * (`optionsHostPile.delegation`, `===`) : un job historique sans `botId` reste
   * traité exactement comme avant L11.
   *
   * ⚠️ Pourquoi ICI et pas dans la porte GPU : le run DISTANT (`chatReplyGenerator`,
   * construit plus haut) en a besoin à chaque réponse, et il lit ce porteur au
   * moment de la réponse — jamais à sa construction.
   */
  const portsDelegationBots = new Map<
    string,
    NonNullable<PiHostOptions["delegation"]>
  >();
  const sourcesEvenementsBots = new Map<
    string,
    NonNullable<PiHostOptions["eventSource"]>
  >();
  const delegationPourBot = (botId: string): PiHostOptions["delegation"] => {
    if (delegation === undefined) return undefined;
    const existant = portsDelegationBots.get(botId);
    if (existant !== undefined) return existant;
    const port = portDelegationBot(delegation, botId);
    portsDelegationBots.set(botId, port);
    return port;
  };
  const evenementsDuBotPour = (botId: string): PiHostOptions["eventSource"] => {
    if (delegation === undefined) return undefined;
    const existant = sourcesEvenementsBots.get(botId);
    if (existant !== undefined) return existant;
    const source = evenementsDuBot(delegation, delegation, botId);
    sourcesEvenementsBots.set(botId, source);
    return source;
  };
  /** Désabonnement du rechargement À CHAUD des modèles LLM (voir plus bas). */
  let stopLlmHotReload: (() => void) | undefined;
  /** Désabonnement de l'annonce du FUSEAU des horodatages (voir plus bas). */
  let stopTimeZoneReload: (() => void) | undefined;

  /**
   * FUSEAU des horodatages — POINT UNIQUE côté serveur (réglage `ui.timeZone`,
   * défaut `UTC`).
   *
   * ⚠️ Relu À CHAQUE appel (`apply: hot`) : prompts locaux, fils de canal,
   * préfixes stockés, trames `welcome`/`time_zone`. Jamais le fuseau du PROCESS
   * (le conteneur peut être en UTC ou non) : `src/pi/timestamp.ts` reçoit
   * toujours ce fuseau explicitement.
   */
  const fuseauHorodatage = (): string =>
    effectiveTimeZone(config.getString("ui.timeZone"));
  /** Désabonnement des DÉCLENCHEURS de notification (voir plus bas). */
  let stopPushTriggers: (() => void) | undefined;

  /**
   * RÉACTIONS de l'utilisateur aux messages de Yuki (volume `state`, fichier
   * SÉPARÉ). Créé AVANT la porte GPU : la couche transport le reçoit plus bas.
   * ⚠️ Une réaction n'est NI un message NI un souvenir : elle ne déclenche aucun
   * tour et ne va jamais dans le JSONL de session.
   */
  const reactionStore = ReactionStore.open({
    path: env.reactionsStorePath,
    logger,
  });
  logger.info("reactions.ready", {
    path: reactionStore.filePath,
    count: reactionStore.size,
  });

  /**
   * Une RÉGULARITÉ de réactions devient (ou non) un SOUVENIR — avec les gardes
   * EXISTANTS de la mémoire durable :
   *  - le texte est écrit par le CODE (`regularityMemory`, déterministe) ;
   *  - `MemoryService.onReactionRegularity` applique le filtre déterministe, exige
   *    la justification (`why`), puis la déduplication (texte identique et
   *    quasi-doublon) avant d'écrire ;
   *  - une réaction ISOLÉE n'arrive jamais ici (seuil dans `ReactionStore`).
   */
  function rememberReactionRegularity(regularity: ReactionRegularity): void {
    const candidate = regularityMemory(regularity);
    if (!candidate || !memoryService) return;
    memoryService.onReactionRegularity?.({
      ...candidate,
      source: REACTIONS_SOURCE,
    });
  }

  // DISCUSSIONS (lot 18) : MIROIR PERSISTANT des canaux distants (index JSON +
  // un JSONL append-only par canal), ouvert AVANT le service pour que l'interface
  // puisse lister les canaux dès le démarrage. Aucun modèle n'est requis : un
  // miroir se lit même en mode dégradé.
  const chatMirror = ChatMirrorStore.open({
    indexPath: env.chatMirrorPath,
    messagesDir: env.chatMirrorDir,
    logger,
  });

  /**
   * LOT 36 (L5) — LES CANAUX PAR BOT.
   *
   * ⚠️ POURQUOI CE BLOC EXISTE : le miroir ci-dessus est celui du bot de la
   * PILE. Jusqu'à L4, `canaux()` du port de publication le servait à TOUS les
   * bots : un bot secondaire proposait donc les canaux d'un autre, et pouvait y
   * écrire. `canauxBots` rend à chaque bot SON miroir (`chatMirrorPath` /
   * `chatMirrorDir` sont des chemins PAR BOT, `src/bots/paths.ts`) et tient la
   * règle « un canal = un bot » AVANT toute publication.
   *
   * ⚠️ Déclaré AVANT le port de publication (qui le lit dans une fermeture),
   * rempli APRÈS le résolveur d'`Env` des bots (il a besoin de leur miroir).
   */
  let canauxBots: CanauxBots<ChatMirrorStore> | undefined;

  /**
   * Propriété des canaux (`state/chat-canaux-proprietaires.json`) : c'est une
   * propriété de l'INSTANCE (un canal n'appartient qu'à un bot), elle ne vit
   * donc pas sous `<state>/bots/<id>/`.
   */
  const proprietairesCanaux = ProprietairesCanaux.open({
    path: cheminProprietairesCanaux(env.mountPoints.state),
    logger,
  });

  /**
   * ⚠️ LOT 3 (MCP) — LES OUTILS DES SERVEURS MCP, DÉCOUVERTS AU DÉMARRAGE.
   *
   * C'est le SEUL moment où un serveur MCP est contacté (`initialize` +
   * `tools/list`) : les outils rendus ici sont ensuite FIGÉS dans l'allowlist et
   * dans les définitions d'outils du host (aucune découverte pendant un tour).
   *
   * ⚠️ TROIS GARDE-FOUS, dans cet ordre :
   *  1. la CAPACITÉ `mcp` du bot est vérifiée dans `preparerMcpDesBots` : un bot
   *     sans elle n'ouvre AUCUNE connexion et n'obtient ZÉRO outil `mcp_*` ;
   *  2. `mcp.serveurs` est lu dans l'overlay DU BOT (portée `bot`) ;
   *  3. tout échec (jeton absent, serveur injoignable, 401, 503, délai) est
   *     journalisé et porté dans l'état — le démarrage continue avec les
   *     serveurs qui répondent.
   */
  const botsPourMcp: BotMcpDeclare[] = [botDuRun, ...bots.aDemarrer.map((entree) => entree.id)]
    .filter((botId, index, tous) => tous.indexOf(botId) === index)
    .map((botId) => ({
      botId,
      capacites: capacitesDuBot(botId),
      // ⚠️ Lecture TOLÉRANTE (`lireServeursMcp`) : un store à moitié écrit ne
      // doit jamais empêcher le démarrage.
      serveurs: lireServeursMcp(
        (configsBots.get(botId) ?? config).getString("mcp.serveurs"),
      ),
    }));
  let preparationMcp: PreparationMcp = PREPARATION_MCP_VIDE;
  try {
    preparationMcp = await preparerMcpDesBots({
      bots: botsPourMcp,
      lireJeton: (nomSecret) => secretStore?.lookup(nomSecret),
      logger,
    });
    for (const [botId, etat] of preparationMcp.etatParBot) {
      const outils = preparationMcp.outilsParBot.get(botId) ?? [];
      logger.info("mcp.bot", {
        bot: botId,
        outils: outils.length,
        serveurs: etat
          .map((serveur) => `${serveur.nom}:${serveur.ok ? "ok" : (serveur.code ?? "echec")}`)
          .join(","),
      });
    }
  } catch (error) {
    // ⚠️ Jamais bloquant : un serveur MCP en échec ne doit pas empêcher le bot
    // de démarrer (la découverte elle-même ne lève pas — ceci est le filet).
    logger.warn("mcp.preparation.echec", { error: messageOf(error) });
    preparationMcp = PREPARATION_MCP_VIDE;
  }
  /**
   * OUTILS MCP DÉCOUVERTS POUR UN BOT (noms exposés `mcp_<serveur>_<outil>`).
   *
   * ⚠️ Ils rejoignent `ToolAllowlistOptions.outilsMcp` et passent ensuite par
   * `filtrerSelonCapacites` comme tous les autres outils : la capacité `mcp`
   * reste la seule interruptrice.
   */
  const outilsMcpDuBot = (botId: string): readonly string[] =>
    preparationMcp.outilsParBot.get(botId) ?? [];

  /**
   * Libraire CONFIGURÉ (URL de base renseignée) et CAPTURES de pages web activées.
   *
   * ⚠️ Lus À CHAUD ici : `lightToolOptions` est partagée par le host local (créé au
   * démarrage, porte GPU) et par un run distant (calculé à chaque réponse). Au
   * démarrage, ces deux lectures donnent EXACTEMENT les valeurs figées utilisées par
   * le host : la politique locale ne change pas d'un élément.
   */
  const librarianConfiguredNow = (): boolean =>
    config.getString("librarian.baseUrl").trim() !== "";
  const librarianCaptureEnabledNow = (): boolean =>
    librarianConfiguredNow() && config.getString("librarian.screenshot") === "on";

  /**
   * Options de POLITIQUE d'outils du rôle LÉGER — UNE SEULE source.
   *
   * ⚠️ Utilisée à l'IDENTIQUE par le host de la conversation locale (`createPiHost`,
   * plus bas) et par un run DISTANT (réponse publiée dans un canal). Ajouter un outil
   * ici l'ajoute aux deux ; oublier de le retirer là-bas n'est pas possible, il n'y a
   * pas de seconde liste. Le calcul final reste `toolAllowlistForChat`
   * (`src/llm/tool-policy.ts`), qui RETIRE de tout run distant les outils exigeant une
   * approbation humaine (impossible à donner depuis un canal).
   */
  const lightToolOptions = (): ToolAllowlistOptions => ({
    // ⚠️ CAPACITÉS DU BOT ACTIF (lot 35h) : elles INTERSECTENT l'allowlist
    // ci-dessous dans `toolAllowlist`/`toolAllowlistForChat`
    // (`filtrerSelonCapacites`). Placées ICI, elles valent pour le host LOCAL **et**
    // pour chaque run de CANAL : il n'y a pas de seconde liste à filtrer. `[]`
    // (bot neuf) ⇒ allowlist VIDE.
    capacites: capacitesBot,
    // ⚠️ Délégation : il faut un worker lourd (donc `execution` ou `delegation`)
    // ET le modèle lourd disponible. Sans worker, rien ne peut être délégué.
    delegationEnabled: heavyAvailableAtStart && workerLourdAutorise(capacitesBot),
    // ⚠️ INVERSION DES RÔLES : le LÉGER n'a AUCUN outil d'action. Il garde
    // la lecture, la conversation, la délégation, l'annuaire des agents,
    // l'archive et le libraire (consultation). `run_command` et
    // `capturer_ecran` sont portés par le worker lourd (voir plus haut).
    // ⚠️ Indépendant de l'exécution : consulter les agents n'est pas
    // exécuter. Actif dès que le registre d'agents existe.
    directoryEnabled: agentDirectory !== undefined,
    // Secrets : consulter les NOMS (jamais les valeurs) pour savoir quoi
    // référencer en délégation. Actif dès que le coffre est initialisé.
    secretsEnabled: secretStore !== undefined,
    // DEMANDE de secret (`demander_secret`) : ouvre une fenêtre de saisie
    // DANS la conversation. Actif dès que le service d'exécution expose le
    // port de demande (le coffre doit être utilisable).
    secretRequestsEnabled: agentExecution !== undefined,
    // Lot 13 : l'archive « vie antérieure » est consultable à la demande.
    heritageEnabled: true,
    // Archive des conversations mises de côté : recherche PLEIN TEXTE en
    // LECTURE SEULE, sur demande EXPLICITE de l'utilisateur.
    conversationArchiveEnabled: conversationArchive !== undefined,
    // ⚠️ CONSIGNES DURABLES (`memoriser_consigne`, `ajouter_fait`,
    // `lister_consignes`, `oublier_consigne`) : TOUJOURS actives — le fichier est
    // celui du bot, et l'humain peut tout supprimer (interface ou édition à la
    // main). La capacité `memoire` les filtre ensuite, comme les archives.
    consignesEnabled: true,
    // Libraire : quatre outils + capture (selon l'URL et le réglage au
    // démarrage ; décision prise à la création du host).
    librarianEnabled: librarianConfiguredNow(),
    librarianCaptureEnabled: librarianCaptureEnabledNow(),
    // FICHIERS : `envoyer_fichier` (Yuki RENVOIE un fichier de la
    // conversation). Toujours actif : le stockage existe dès le démarrage.
    filesEnabled: true,
    // IMAGES générées : l'outil `generer_image` est TOUJOURS proposé (il
    // refuse explicitement tant qu'aucune URL de serveur n'est configurée,
    // avec la marche à suivre) — configurer ComfyUI ne demande donc aucun
    // redémarrage.
    imagesEnabled: true,
    // ⚠️ ENVOI DE MESSAGE (`envoyer_message`, 2026-11-04) : TOUJOURS actif. Il publie
    // dans la conversation où Yuki répond, par le chemin de publication ordinaire
    // (`ReplyProgress` en canal, `publierMessage` en local) — il n'ouvre rien et ne
    // touche à aucune machine. C'est lui qui permet une réponse étalée sur plusieurs
    // messages successifs (« une décimale par message »), y compris dans le fil
    // « Déclencheurs », qui est une session LOCALE.
    messagesEnabled: true,
    // ⚠️ ENVOI PROGRAMMÉ (`programmer_envoi`, lot 28) : TOUJOURS actif, pour la même
    // raison que `envoyer_message` — c'est un message, pas une action. C'est l'outil
    // qui manquait quand Yuki a répondu « je n'ai pas de minuteur » (2026-11-04) : le
    // planificateur existait déjà (lot 2), il n'avait pas de porte d'entrée.
    envoisProgrammesEnabled: true,
    // ⚠️ TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : TOUJOURS actif — « à 8 h, résume-moi
    // le journal » n'était jusqu'ici qu'un envoi de texte figé. L'outil ne fait rien
    // maintenant : il programme une DEMANDE que le worker lourd exécutera à l'heure dite.
    // ⚠️ Le worker lourd ne l'obtient pas (`TOOL_POLICY.heavy.planifierTaches: []`) : une
    // tâche de fond ne programme pas de tâche de fond.
    planifierTacheEnabled: true,
  });

  /**
   * ⚠️ ALLOWLIST FINALE du rôle léger pour UN bot (`toolAllowlistForChat`) : elle
   * sert À LA FOIS de politique d'outils au host et de contenu au bloc `<outils>`
   * du prompt (point d'assemblage : `src/llm/prompt-systeme.ts`). Une seule
   * liste ⇒ le prompt ne peut pas annoncer autre chose que ce que le bot a.
   *
   * ⚠️ MÊME base que `lightToolOptions()` : seule la clé `capacites` change, pour
   * que le prompt d'un bot secondaire décrive SES outils, pas ceux d'un autre.
   */
  const outilsLegerDuBot = (botId: string): readonly string[] =>
    toolAllowlistForChat(
      "light",
      {
        ...lightToolOptions(),
        capacites: capacitesDuBot(botId),
        // ⚠️ OUTILS MCP DE CE BOT (lot 3) : noms découverts à SON démarrage —
        // liste FIGÉE. Filtrés par la capacité `mcp` juste à côté, comme les
        // autres : un bot sans la capacité n'en garde AUCUN.
        outilsMcp: outilsMcpDuBot(botId),
      },
      { chatMode: "local", remoteAgents: false, remoteTools: false },
    );

  /**
   * ⚠️ OPTIONS DE POLITIQUE DU RÔLE LOURD — **UNE SEULE SOURCE** pour les runs
   * DIFFÉRÉS (tâche planifiée de `planifier_tache`, étape de chaîne, déclencheur,
   * job de `delegate`).
   *
   * Elle est utilisée à l'IDENTIQUE par :
   *  - la fabrique du worker lourd (`creerWorkerLourd`, plus bas) — donc les
   *    outils que la tâche REÇOIT ;
   *  - {@link outilsDifferesDuBot} — donc le bloc `<outils>` de son prompt et le
   *    DIAGNOSTIC des outils manquants (`src/sources/outils-differes.ts`).
   * Une seule liste ⇒ le prompt ne peut pas annoncer autre chose que ce que la
   * tâche a, et un échec ne peut pas nommer un outil qui était disponible.
   *
   * ⚠️ RELUE À CHAQUE EXÉCUTION (le worker reçoit une FONCTION) : une capacité
   * accordée à un bot, ou un libraire configuré entre-temps, profite aux tâches
   * DÉJÀ programmées — jamais seulement aux nouvelles.
   */
  const heavyToolOptions = (botId: string): ToolAllowlistOptions => {
    // ⚠️ MÉMOIRE DU BOT : les archives de RECHERCHE sont celles de CE bot
    // (`outils.archive`, `outils.env.heritageDir`) — jamais celles de la pile
    // pour un bot secondaire. Le repli n'existe que pour le bot du run.
    const outilsDuBot = outilsBotsParId?.get(botId);
    const heritageDisponible =
      (outilsDuBot?.env.heritageDir ??
        (botId === botDuRun ? heritageStore?.dirPath : undefined)) !== undefined;
    const archiveDisponible =
      (outilsDuBot?.archive ?? (botId === botDuRun ? conversationArchive : undefined)) !==
      undefined;
    return {
      capacites: capacitesDuBot(botId),
      executionEnabled: executionDuBot(botId) !== undefined,
      screenshotsEnabled: executionDuBot(botId) !== undefined,
      fileTransferEnabled: agentTransfers !== undefined,
      fileListEnabled: filesService !== undefined,
      fileReadEnabled: filesService !== undefined,
      secretsEnabled: secretStore !== undefined,
      imagesEnabled: comfyGenerator !== undefined,
      // ⚠️ LIBRAIRE + LECTURE DE PAGE WEB (bug du 2026-11-16) : une tâche différée
      // qui « relève les prix de ces pages » doit pouvoir les LIRE. Sans cette
      // ligne, elle se réveillait sans `recherche_libraire` ni `lire_page_web` et
      // rendait un échec muet. MÊME source de vérité que la conversation : les
      // ports (`librarianDifferes`) et les capacités `libraire`/`web` du bot.
      librarianEnabled: librarianDifferes !== undefined,
      // ⚠️ PAS de capture : `TOOL_POLICY.heavy.librarianCapture` est vide (garde
      // « le rôle lourd n'a JAMAIS `capture_libraire` », conservée).
      // ⚠️ RECHERCHE MÉMOIRE (audit 2026-11-20) : la MÊME capacité `memoire` que la
      // conversation ouvre `archive_vie_anterieure` et
      // `chercher_conversations_archivees` sur les stores DU BOT. Un run planifié
      // peut donc RETROUVER ce que son bot a appris, sans écrire.
      heritageEnabled: heritageDisponible,
      conversationArchiveEnabled: archiveDisponible,
      // ⚠️ OUTILS MCP DU BOT (lot 5) : les noms découverts à SON démarrage — les
      // DEUX formes, `mcp_<serveur>_<outil>` (serveurs directs) ET
      // `agent_mcp_<serveur>` (serveurs en « agent dédié »), exactement la même
      // liste que le rôle léger (`outilsMcpDuBot`, plus haut). Avant ce lot, un
      // run différé/délégué n'en avait AUCUN : il ne pouvait agir sur aucun des
      // serveurs MCP de son bot.
      // ⚠️ La capacité `mcp` reste la SEULE interruptrice (`filtrerSelonCapacites`
      // par préfixe : `mcp` sur `mcp_*` ET sur `agent_mcp_*`) : un bot sans elle
      // n'en garde AUCUN, même si la liste en contient.
      outilsMcp: outilsMcpDuBot(botId),
    };
  };

  /**
   * ALLOWLIST RÉELLE d'un run DIFFÉRÉ pour UN bot, calculée MAINTENANT.
   *
   * ⚠️ C'est elle que `SourcesService` diagnostique (`outilsDifferes`) pour
   * NOMMER un outil manquant (« outils manquants : recherche_libraire ») au lieu
   * de publier « la tâche de fond n'a pas abouti ».
   */
  const outilsDifferesDuBot = (botId: string): readonly string[] =>
    toolAllowlist("heavy", heavyToolOptions(botId));

  /**
   * Écrivain d'un canal distant (JUGE du mode `auto`, RÉDACTEUR de la réponse).
   *
   * ⚠️ Modèle LÉGER et réflexion `off` : juger un message ou rédiger trois phrases
   * n'est pas une tâche de raisonnement long. `timeoutMs` est BORNÉ par usage (un juge
   * lent retarderait la réponse au message). Modèle introuvable ⇒ l'écrivain LÈVE, et
   * l'appelant le traduit en refus explicite (jamais une réponse vide publiée).
   *
   * ⚠️ `run` (facultatif) porte la POLITIQUE et les OUTILS du run : seul le
   * RÉDACTEUR d'une réponse en reçoit — le juge n'exécute rien.
   */
  const chatWriter = (
    systemPrompt: string,
    /**
     * Délai de l'appel (ms) — FIXE ou RELU à chaque tour.
     *
     * ⚠️ La réponse d'un CANAL le passe en FONCTION : la borne dépend des outils
     * longs réellement autorisés INLINE, donc de la politique du run, recalculée à
     * chaque réponse (`apply: hot`). Une valeur figée à la construction ignorerait
     * un changement de `chat.remoteAgents` sans redémarrage.
     */
    timeoutMs: number | (() => number),
    label: string,
    run?: {
      tools: () => readonly string[];
      customTools: () => readonly unknown[];
      /**
       * EXTENSIONS du run : la CONSIGNE D'ACCUSÉ (`ackRuleFor(tools)`) et, sous
       * `actives` seulement, la RÈGLE DE DÉLÉGATION + la liste des jobs du canal
       * (`createRemoteRunTools`, `src/pi/chat-run.ts`).
       */
      extensionFactories?: () => readonly unknown[];
      onTool?: (event: SdkToolEvent) => void;
    },
    botId = config.botId,
  ) =>
    createSdkPromptWriter({
      cwd: env.piCwd,
      agentDir: env.piAgentDir,
      authPath: join(env.piAgentDir, "auth.json"),
      modelsPath,
      systemPrompt,
      modelReference: () => liveLightReference(botId),
      thinking: "off",
      timeoutMs: typeof timeoutMs === "function" ? timeoutMs : () => timeoutMs,
      logger,
      label,
      ...(run
        ? {
            tools: run.tools,
            customTools: run.customTools,
            ...(run.extensionFactories ? { extensionFactories: run.extensionFactories } : {}),
            ...(run.onTool ? { onTool: run.onTool } : {}),
          }
        : {}),
    });

  /**
   * PUBLICATION d'un texte (et, facultativement, d'un fichier du store) dans un
   * CANAL distant — Mattermost ou Discord, selon l'identifiant de conversation.
   *
   * ⚠️ Deux usages seulement, et aucun n'est le chemin NORMAL d'une réponse :
   *  - le FICHIER envoyé par `envoyer_fichier` (Yuki, dans son tour) ;
   *  - le REPLI du réveil de job, quand le tour de Yuki n'a pas pu avoir lieu
   *    (`createChannelAwareWaker`, plus bas) — c'est le SEUL cas où le serveur
   *    écrit de lui-même, et il le dit.
   * La plateforme est déduite de l'identifiant miroir (`mm-…`/`dc-…`) : un run né
   * dans un salon Discord poste sur Discord même si l'interface affiche Mattermost
   * (lot 21).
   *
   * ⚠️ Lève quand l'envoi est impossible (plateforme inconnue, adaptateur sans
   * `send`, canal absent du miroir) : l'appelant journalise — jamais un échec
   * silencieux qui laisserait quelqu'un attendre.
   */
  const envoyerDansCanal = async (
    conversationId: string,
    text: string,
    fichiers?: readonly string[],
    filDe?: string,
    /**
     * ⚠️ LOT 36 (L10) : le bot qui publie. Son adaptateur, donc SON jeton — un
     * bot secondaire qui publierait avec le jeton du bot du run écrirait sous une
     * autre identité (ou échouerait sur un canal où il n'est pas).
     */
    botId: string = botDuRun,
  ): Promise<void> => {
    const plateforme = mirrorPlatformOf(conversationId);
    if (!plateforme) {
      throw new Error(
        `Conversation « ${conversationId} » : la plateforme du canal est inconnue.`,
      );
    }
    const adapter =
      botId === botDuRun ? getAdapter(plateforme) : adaptateursChat.pour(botId, plateforme);
    if (adapter === undefined) {
      throw new Error(
        `Le bot « ${botId} » n'a aucun compte ${plateforme} connecté : ` +
          `enregistrez son jeton (YUKI_CHAT_${botId.toUpperCase().replace(/-/g, "_")}` +
          `__${plateforme.toUpperCase()}) dans Configuration → Conversation.`,
      );
    }
    if (!adapter.send) {
      throw new Error(
        `La plateforme « ${plateforme} » n'accepte aucun envoi de message.`,
      );
    }
    await adapter.send(conversationId, {
      kind: "texte",
      text,
      ...(fichiers && fichiers.length > 0 ? { fichiers } : {}),
      // ⚠️ `root_id` : répondre DANS un fil existant, jamais à la racine par accident.
      ...(filDe !== undefined && filDe !== "" ? { threadRootId: filDe } : {}),
    });
  };

  /**
   * PORT de publication inter-canal (`publier_dans_canal`) — FABRIQUÉ ICI, UNE SEULE
   * DÉFINITION, pour ses DEUX porteurs :
   *  - les RUNS de canal (`createRemoteReplyGenerator`, ci-dessous) ;
   *  - le WORKER LOURD (`createSdkHeavyWorker`, plus bas) : depuis le 2026-11-02 il
   *    peut publier le livrable d'un job (une image) dans un AUTRE canal, parce que
   *    c'est LUI qui le produit — sans cet outil, l'image retombait dans le canal de
   *    conversation, ce que l'utilisateur refusait explicitement.
   *
   * ⚠️ Le périmètre « canaux SUIVIS, même plateforme » est tenu par le PORT
   * (`src/chat/reply/channel-post.ts`), jamais par le modèle : un nom inventé est
   * refusé avec la marche à suivre (Configuration → Conversation → « Discussions —
   * Mattermost / Discord »). `conversationSource` est la garde ANTI-FUITE : un
   * fichier joint ne peut venir QUE de la conversation propriétaire (un identifiant
   * volé ailleurs est refusé, et les conversations LOCALES restent hors de portée).
   */
  const portDePublication = (
    /**
     * Conversation PROPRIÉTAIRE des fichiers joints, ou `undefined`.
     *
     * ⚠️ `undefined` = AUCUN contrôle d'appartenance, et c'est réservé à UN cas : la
     * publication d'un ENVOI PROGRAMMÉ (`publierEnvoiProgramme`, plus bas). Les
     * fichiers y ont été validés à la PROGRAMMATION (conversation source du run,
     * plateforme, taille), et à l'heure dite il n'y a plus de run — la cible n'est donc
     * pas la conversation d'origine. Les enregistrements ne peuvent venir que du
     * service (`envois-programmes.json`, écrit par le serveur seul).
     */
    conversationSource: string | undefined,
    plateforme: RemotePlatform,
    /** Bot qui PUBLIE : ses canaux, et le refus s'il ne possède pas la cible. */
    botId: string,
  ) =>
    createChannelPostPort({
      plateforme,
      ...(conversationSource !== undefined ? { conversationSource } : {}),
      // ⚠️ SES canaux, jamais ceux de l'instance : un bot sans miroir ne propose
      // RIEN plutôt que les canaux d'un autre (garde de L5).
      canaux: () => canauxBots?.canaux(botId) ?? [],
      // ⚠️ APPARTENANCE AVANT PUBLICATION : le canal est revendiqué au premier
      // envoi réussi ; s'il appartient à un AUTRE bot, rien ne part et le refus
      // le NOMME (sinon deux réponses au même message).
      autoriser: (cible) =>
        canauxBots?.revendiquerEtAutoriser(botId, cible) ?? { ok: true },
      // ⚠️ UN SEUL mécanisme d'envoi : `envoyerDansCanal` (téléversement +
      // `file_ids` + échec VISIBLE). Aucun second chemin de fichiers.
      envoyer: ({ conversationId: cible, texte, filDe, fichierIds }) =>
        envoyerDansCanal(cible, texte, fichierIds, filDe, botId),
      // ⚠️ RÉSOLUTION CÔTÉ SERVEUR des identifiants du store : propriété
      // (`sessionId`) et taille, jamais un chemin disque. Un identifiant
      // inconnu/expiré est refusé, jamais ignoré en silence.
      fichier: (fichierId) => filesStore.get(fichierId),
      // Borne de taille par fichier : celle du dépôt (`files.maxFileBytes`),
      // appliquée AVANT l'appel réseau (un binaire ne se tronque pas).
      maxFichierBytes: () => config.getNumber("files.maxFileBytes"),
      // Le fil demandé doit exister dans CE canal (garde avant tout appel réseau).
      filConnu: (cible, racine) => chatMirror.has(cible, racine),
      logger,
    });

  // --- ENVOIS PROGRAMMÉS (lot 28) : « poste cette image à 16h10 » -------------
  // ⚠️ CE QUE CE BLOC FERME (production, 2026-11-04 15:54) : Yuki a répondu qu'elle ne
  // pouvait pas programmer une publication « car je n'ai pas de minuteur ». C'était
  // exact pour elle — le planificateur existe depuis le lot 2 — et cet outil est sa
  // seule porte d'entrée. Aucun second ordonnanceur n'est créé : c'est le balayeur des
  // déclencheurs (`DeclencheurBalayeur`, plus bas) qui appelle `executerDus`.
  const envoisProgrammesStore = EnvoisProgrammesStore.open({
    path: env.envoisProgrammesPath,
    logger,
  });
  /**
   * PUBLICATION d'un envoi dû — ⚠️ LE MÊME CHEMIN que les autres messages :
   *  - CANAL : `createChannelPostPort` + `envoyerDansCanal` (donc `adapter.send` et sa
   *    file PAR CONVERSATION, `src/chat/reply/send-queue.ts:22`) — le point
   *    d'étranglement exact de la `ReplyProgress` d'un tour, bornes de plateforme
   *    comprises (`couperPourPlateforme`) ;
   *  - LOCAL : `PiHost.publierMessage`, le chemin de `envoyer_message` en local
   *    (`src/pi/sdk-host.ts:2489`).
   * Elle LÈVE en cas d'échec : le service en fait un échec PERSISTÉ et JOURNALISÉ,
   * jamais une perte silencieuse (canal quitté, fil supprimé, session disparue).
   *
   * ⚠️ LOT 36 (L5) : elle publie avec le host et les canaux du BOT DE L'ENVOI
   * (`botId`), jamais ceux de l'instance. Une cible LOCALE d'un bot dont le host
   * n'a pas démarré ÉCHOUE avec sa raison (plutôt que de publier dans un fil du
   * bot du run).
   */
  const publierEnvoiProgramme = async (
    input: {
      cible: CibleEnvoi;
      texte: string;
      fichierIds?: readonly string[];
    },
    botId: string = botDuRun,
  ): Promise<void> => {
    if (input.cible.type === "local") {
      // ⚠️ Le host DU BOT : un envoi programmé par un bot secondaire part dans SES
      // sessions, jamais dans celles du bot du run.
      const hostCible = hostDuBot(botId);
      if (hostCible === undefined) {
        throw new Error("Le host Pi n'est pas disponible : l'envoi n'a pas pu être publié.");
      }
      if (typeof hostCible.publierMessage !== "function") {
        throw new Error(
          "Ce host ne sait pas publier dans une conversation sans tour de modèle : " +
            "l'envoi programmé n'a pas pu partir.",
        );
      }
      await hostCible.publierMessage(input.cible.sessionId, input.texte);
      return;
    }
    // ⚠️ `conversationSource: undefined` : l'appartenance des fichiers a été vérifiée à
    // la PROGRAMMATION. Revalider ici contre la cible refuserait tout fichier produit
    // dans la conversation d'origine (le cas d'usage : une image générée ici, publiée
    // dans « L'Imagerie »).
    const port = portDePublication(undefined, input.cible.plateforme, botId);
    const issue = await port.publier({
      canal: input.cible.conversationId,
      texte: input.texte,
      ...(input.fichierIds !== undefined && input.fichierIds.length > 0
        ? { fichierIds: input.fichierIds }
        : {}),
    });
    if (!issue.ok) throw new Error(issue.raison);
  };
  const envoisProgrammes = new EnvoisProgrammesService({
    store: envoisProgrammesStore,
    journal: declencheursJournal,
    // Canaux SUIVIS relus à chaque programmation (`apply: hot`) : le périmètre est le
    // même que `publier_dans_canal`, et il est tenu côté serveur.
    // ⚠️ LOT 36 (L5) : ceux du BOT DE LA PILE — ce service est le sien.
    canaux: () => canauxBots?.canaux(botDuRun) ?? [],
    fichier: (fichierId) => filesStore.get(fichierId),
    maxFichierBytes: () => config.getNumber("files.maxFileBytes"),
    publier: publierEnvoiProgramme,
    logger,
  });
  /** Port rendu aux OUTILS (host local et runs de canal) : programmer, rien de plus. */
  const portEnvoisProgrammes = {
    programmer: async (request: ProgrammationInput) => envoisProgrammes.programmer(request),
  };
  /**
   * Port rendu aux OUTILS de TÂCHES (lot 31 + 2026-11-22) : programmer une tâche que le
   * worker lourd exécutera à l'heure dite, la lister, la modifier, la supprimer. Le
   * service tient toutes les bornes (30 s, quota de 20, 20 sources durables, fin de
   * récurrence), le nom slugifié et la cible — l'outil ne décide de rien.
   * ⚠️ AUCUN HORIZON de date (2026-11-22) : une échéance lointaine est acceptée.
   */
  const portPlanificationTache = {
    planifier: async (request: PlanificationTacheInput) =>
      sourcesService.planifierTache(request),
    // ⚠️ GESTION DES TÂCHES (2026-11-22) : lister/modifier/supprimer — MÊME service,
    // donc MÊME `sources.json` (celui du bot de la pile) et mêmes bornes. Aucune
    // capacité nouvelle : les outils restent dans le groupe `planifierTaches`.
    lister: async () => sourcesService.listerTaches(),
    modifier: async (request: ModificationTacheInput) => sourcesService.modifierTache(request),
    supprimer: async (request: { id: string }) => sourcesService.supprimerTache(request.id),
  };
  /**
   * ⚠️ AUDIT 2026-11-20 — PORTS DE PLANIFICATION **PAR BOT** (défaut ①).
   *
   * Ce qui était cassé : un tour né dans le canal du bot `grolaf` recevait les ports
   * de la PILE (`portEnvoisProgrammes` / `portPlanificationTache` ci-dessus).
   * Conséquences mesurées :
   *  - `planifier_tache` écrivait la tâche dans `state/bots/<bot du run>/sources.json`
   *    (`src/index.ts`, `sourcesService` = pile) : elle était donc exécutée ET
   *    publiée par le bot du run, pas par le bot demandeur ;
   *  - `programmer_envoi` REFUSAIT le canal de `grolaf` : les miroirs de la pile ne
   *    le contiennent pas (`EnvoisProgrammesService.resoudreCible`).
   *
   * ⚠️ LA RÈGLE : le service est celui du bot QUI A REÇU LE MESSAGE (le `botId` de
   * l'adaptateur, `botDuTourDistant`), jamais la pile.
   * ⚠️ Bot NON résolu (ou sans service) ⇒ refus NOMMÉ `bot_inconnu` : jamais de repli
   * silencieux sur la pile, sinon la tâche d'un bot retomberait chez un autre.
   * ⚠️ Le run LOCAL (web) ne passe PAS par ici : son host est celui du bot affiché et
   * reçoit SES ports (`optionsHostBot`, `src/bots/hosts.ts`) — inchangé.
   *
   * ⚠️ La CONSTRUCTION de ces ports est dans `src/sources/ports-bot.ts` (testable
   * sans `main()`, qui n'est jamais exécuté par les tests).
   */
  const portsPlanificationPour = (botId: string) => ({
    envoisProgrammes: portEnvoisPourBot(sourcesParBot, botId),
    planifierTache: portPlanificationPourBot(sourcesParBot, botId),
  });
  logger.info("envois.ready", {
    store: env.envoisProgrammesPath,
    en_attente: envoisProgrammes.enAttente,
    connus: envoisProgrammes.lister().length,
  });

  // ── LOT 35j / LOT 36 (L3-c) : PILES SOURCES PAR BOT (chemin UNIQUE) ───────
  /**
   * ⚠️ POURQUOI UNE FABRIQUE, ET PAS UNE SECONDE CONSTRUCTION DANS `index.ts` :
   * chaque bot a SON `sources.json`, SA boîte, SON journal, SES pré-autorisations
   * et SES envois (chemins résolus par `pathsForBot`, `src/bots/paths.ts`). Cette
   * fabrique est le SEUL endroit qui les ouvre : aucun appelant ne peut atteindre
   * les fichiers d'un bot en contournant `SourcesParBot`.
   *
   * ⚠️ Le bot ACTIF réutilise les objets DÉJÀ construits plus haut (ceux qu'affiche
   * `/config`) : deux instances écriraient le même `sources.json` — la règle « un
   * seul rédacteur » vaut aussi ici.
   *
   * ⚠️ `envPourBot` attend l'`Env` de l'INSTANCE (`bots.envInstance`) :
   * `pathsForBot` y ajoute `<pi>/sessions/<botId>`, donc lui repasser un `Env`
   * déjà résolu empilerait `<botId>/<botId>`.
   */
  /**
   * ⚠️ LOT 36 (L3-c) — UN SEUL RÉSOLVEUR D'`Env` PAR BOT, PARTAGÉ.
   * `envPourBot` n'est PAS idempotent (`pathsForBot` surcharge `piSessionsDir` en
   * `<pi>/sessions/<botId>` : le réappliquer empile `<bot>/<bot>`). Il est donc
   * résolu UNE fois par bot, ici, et servi au même objet à ses deux consommateurs :
   *  - cette fabrique de piles (sources / envois / pré-autorisations) ;
   *  - la fabrique d'outils (L3-b, `creerOutilsBots({ resoudreEnvBot })`).
   * ⚠️ La pile de l'`Env` du bot ACTIF est SEMÉE au démarrage : son `Env` vient de
   * `preparerMultiBot` et n'est jamais recalculé (identité du champ `env` de sa pile).
   */
  const envsBots = creerResolveurEnvBot({
    envInstance: bots.envInstance,
    mode: bots.mode,
    pile: botDuRun,
    envPile: env,
  });
  /**
   * ⚠️ LOT 36 (L5) — UN MIROIR PAR BOT, ET « UN CANAL = UN BOT ».
   *
   *  - le bot de la PILE reçoit le miroir DÉJÀ ouvert (`chatMirror`, `===`) :
   *    non-régression exacte du chemin d'avant L5 ;
   *  - un autre bot reçoit SON miroir, ouvert à la première demande
   *    (`ChatMirrorStore.open` sur SES chemins, construits par `envsBots`), puis
   *    mémorisé (aucune relecture à chaque publication).
   */
  canauxBots = new CanauxBots({
    botDuRun,
    miroir: (botId) => {
      if (botId === botDuRun) return chatMirror;
      const envBot = envsBots.pour(botId);
      return ChatMirrorStore.open({
        indexPath: envBot.chatMirrorPath,
        messagesDir: envBot.chatMirrorDir,
        logger,
      });
    },
    proprietaires: proprietairesCanaux,
    logger,
  });
  logger.info("chat.canaux.bots", {
    pile: botDuRun,
    proprietaires: Object.keys(proprietairesCanaux.tout()).length,
  });
  /** Services des AUTRES bots ouverts avant que les hosts ne soient prêts. */
  const servicesSourcesEnAttente: { service: SourcesService; botId: string }[] = [];
  /**
   * Branchement TARDIF (host Pi + ports de délégation) des services par bot :
   * une pile ouverte APRÈS `host.start()` est branchée immédiatement, une pile
   * ouverte AVANT (route d'administration) le sera par le vidage de la file.
   *
   * ⚠️ LOT 36 (L3-d) : le réveil est celui du host DE CE BOT (`botId`) quand il
   * a démarré — un déclencheur publie dans les sessions de son bot, pas dans
   * celles du bot du run. Repli (bot sans host démarré) : le host de l'instance,
   * exactement comme avant L3-d.
   */
  let brancherServiceSources:
    | ((service: SourcesService, botId: string) => void)
    | undefined;
  /**
   * ⚠️ OUTILS PAR BOT (L3-b), construits PLUS BAS (dans le bloc du host) : la
   * fabrique les lit par ce relais, à chaque ouverture de pile. Une variable
   * (et non une valeur) parce que la pile du bot actif est ouverte AVANT eux.
   */
  let outilsBotsParId: Map<string, OutilsBot> | undefined;
  /**
   * ⚠️ ÉDITION des règles communes (`GET/PUT /api/self/rules`) : construite avec
   * les outils du bot de la pile, consommée par les routes du gateway. Elle écrit
   * LE FICHIER LU (mêmes candidats que l'injection).
   */
  let reglesAdminEffectives: ReglesAdminEffectives | undefined;
  /**
   * CONSTRUCTION DES OBJETS D'UN AUTRE BOT — le SEUL endroit qui ouvre ses
   * fichiers de sources (`pathsForBot`, `src/bots/paths.ts`). Le bot ACTIF ne
   * passe jamais par ici : ses objets sont rendus par identité (voir
   * `existantsPile`), parce que deux instances écriraient le même `sources.json`
   * — « un seul rédacteur » vaut aussi pour les sources.
   */
  const fabriquePiles = new FabriquePilesSources({
    pile: botDuRun,
    envPile: env,
    envs: envsBots,
    configPour: (botId) => configsBots.get(botId),
    outilsPour: (botId) => outilsBotsParId?.get(botId),
    existantsPile: {
      store: sourcesStore,
      inbox: sourcesInbox,
      journal: declencheursJournal,
      preAutorisations: preAutorisationsStore,
      service: sourcesService,
      envois: envoisProgrammes,
    },
    construire: ({ botId, envBot, config: configBot }) => {
      const store = new SourcesStore({ path: envBot.sourcesStorePath, logger });
      const inbox = new SourcesInbox({ path: envBot.sourcesInboxPath, logger });
      const journal = DeclencheurJournal.open({ path: envBot.declencheursJournalPath, logger });
      const preAutorisations = new PreAutorisationStore({
        path: envBot.preAutorisationsPath,
        logger,
        journal,
        // ⚠️ Le registre SAIT à quel bot il appartient (le fichier l'est déjà, par
        // son chemin) et refuse de consommer pour un agent que ce bot ne voit pas
        // (`AgentRecord.bots`). Le bot vient du DÉMARRAGE, jamais d'une demande.
        botId,
        agentAutorise: filtreAgentVisible(agentStoreRef, botId, agentAutorisePourBot),
      });
      // ⚠️ LES BORNES SONT CELLES DE CE BOT (L3-a). Un bot sans runtime de
      // configuration (créé APRÈS le démarrage depuis l'interface) ne peut pas en
      // avoir : on le DIT, et on retombe sur celles de la pile — jamais un silence.
      const bornes = configBot ?? config;
      if (configBot === undefined) {
        logger.warn("sources.pile.config_absente", { bot: botId, repli: botDuRun });
      }
      const service = new SourcesService({
        store,
        inbox,
        journal,
        logger,
        // ⚠️ Le bot de CETTE pile est nommé dans les messages d'outils manquants.
        botId,
        // ⚠️ MÊME diagnostic que la pile du bot actif, avec SES capacités.
        outilsDifferes: () => outilsDifferesDuBot(botId),
        ...(secretStore ? { tokens: secretStore } : {}),
        // ⚠️ Nom de secret PROPRE AU BOT (`YUKI_SOURCE_<BOT>__<NOM>`) : c'est lui
        // qui dit à quel bot appartient le jeton (voir `nomSecretSource`). Pour
        // `yuki`, l'ancien nom reste accepté — aucun secret n'est réécrit.
        secretNames: (nom) => nomsSecretsSource(botId, nom),
        promptTotalChars: () => bornes.getNumber("sources.promptTotalChars"),
        notify: (event) => {
          if (!pushService) return;
          void pushService
            .notify({ kind: "source", ...(event.titre ? { detail: event.titre } : {}) })
            .catch((error: unknown) => {
              logger.warn("sources.notify.failed", {
                source: event.source,
                error: messageOf(error),
              });
            });
        },
      });
      const envois = new EnvoisProgrammesService({
        store: EnvoisProgrammesStore.open({ path: envBot.envoisProgrammesPath, logger }),
        journal,
        // ⚠️ LOT 36 (L5) : SES canaux (son miroir), et la publication se fait
        // avec SON host. Les canaux de l'instance seraient ceux d'un autre bot.
        canaux: () => canauxBots?.canaux(botId) ?? [],
        fichier: (fichierId) => filesStore.get(fichierId),
        // Borne de taille PAR BOT (L3-a) : elle suit sa configuration.
        maxFichierBytes: () => bornes.getNumber("files.maxFileBytes"),
        // ⚠️ UN SEUL chemin de publication, mais CELUI DU BOT : une cible LOCALE
        // est publiée par SON host ; si son host n'a pas démarré, l'envoi est
        // marqué ÉCHOUÉ avec sa raison (jamais publié dans un autre fil).
        publier: (input) => publierEnvoiProgramme(input, botId),
        logger,
      });
      if (brancherServiceSources !== undefined) brancherServiceSources(service, botId);
      else servicesSourcesEnAttente.push({ service, botId });
      return { store, inbox, journal, preAutorisations, service, envois };
    },
    logger,
  });
  // ⚠️ LA PILE DU BOT ACTIF est enregistrée TOUT DE SUITE : elle est construite
  // bien avant le host (les autres services s'y branchent), et c'est elle que
  // `?bot=` sans argument continue de servir. ⚠️ Avec UN bot actif, elle reçoit
  // EXACTEMENT les objets ci-dessus (`===`) et l'`Env` du démarrage : c'est la
  // garde de non-régression de L3-c.
  sourcesParBot.setPileActive(fabriquePiles.ouvrir(botDuRun));
  sourcesParBot.setOuvrir((input) => fabriquePiles.ouvrir(input.botId));

  /**
   * Bot PROPRIÉTAIRE d'une conversation — LE SEUL qui doive parler dedans.
   *
   * ⚠️ FAMILLE DE BUG « bot du run ≠ bot affiché » (2026-11-14) : les réponses aux
   * canaux distants étaient rédigées par le générateur du BOT DU RUN. Dans le canal
   * de `grolaf`, c'est donc Yuki qui répondait (« je suis là, mais je suis Yuki »),
   * alors que la même question posée dans l'interface web — qui passe par le host du
   * bot affiché (`?bot=`) — recevait la bonne personnalité.
   */
  const botDuCanal = (conversationId: string, botId?: string): string =>
    botId ?? proprietairesCanaux.proprietaire(conversationId) ?? botDuRun;

  /**
   * PERSONNALITÉ EFFECTIVE d'un bot, AVEC sa provenance (même résolution que le
   * host local : champ renseigné → fichier DU BOT → fichier HISTORIQUE → défaut).
   *
   * ⚠️ AUCUN REPLI sur la configuration de la PILE : pour un bot sans overlay,
   * lire `config` lirait `prompts.personnalite` de Yuki — c'est exactement la
   * source d'identité étrangère que `refuserPersonnaliteEtrangere` refuse ensuite.
   */
  const personnaliteDuBot = (botId: string): PersonnaliteDuBot => {
    const configBot = botId === botDuRun ? config : configsBots.get(botId);
    // ⚠️ RELECTURE DISQUE : le cache d'un `ConfigRuntime` de bot NON-pile est figé
    // au démarrage (« un seul rédacteur par overlay »). Sans elle, éditer la
    // personnalité d'un bot n'aurait aucun effet sur ses réponses de canal.
    configBot?.reload();
    const outils = outilsBotsParId?.get(botId);
    const candidats = candidatsPersonnalite(
      outils !== undefined
        ? {
            portee: "bot",
            chemin: outils.chemins.personalityPath,
            // ⚠️ Pour le bot de la PILE, ce store EST le store d'instance : le
            // module lit alors le CHEMIN demandé (jamais le fichier d'un autre).
            ...(botId === botDuRun ? {} : { store: outils.personnalite }),
          }
        : undefined,
      { portee: "instance", chemin: personalityStore.filePath, store: personalityStore },
    );
    const resolue = resoudrePersonnaliteBot({ botId, config: configBot, fichiers: candidats });
    return {
      texte: resolue.texte,
      origine: resolue.origine,
      provenance: resolue.provenance,
      fichier: resolue.fichier,
    };
  };

  /**
   * Personnalités connues des AUTRES bots (garde de la composition).
   *
   * ⚠️ Coût borné : un fichier Markdown par bot (et son petit overlay), pas le
   * registre ni le catalogue de configuration.
   */
  const personnalitesDesAutresBots = (botId: string): PersonnaliteConnue[] => {
    const out: PersonnaliteConnue[] = [];
    for (const entree of bots.registre?.bots ?? []) {
      if (entree.id === botId) continue;
      const texte = personnaliteDuBot(entree.id).texte;
      if (texte.trim() === "") continue;
      out.push({ botId: entree.id, texte });
    }
    return out;
  };

  /**
   * Mémoire du journal `chat.reponse.prompt_bot` : une ligne par CHANGEMENT de
   * source, jamais une par réponse (un canal actif noierait le journal).
   */
  const memoirePromptRedacteur = new Map<string, string>();

  /**
   * PROMPT SYSTÈME du rédacteur pour le bot PROPRIÉTAIRE de la conversation.
   *
   * ⚠️ C'est LE point qui manquait : le rédacteur distant ne lisait ni le nom ni
   * `prompts.personnalite` du bot, et répondait donc avec l'identité écrite en dur
   * dans `CHAT_REPLY_SYSTEM_PROMPT` (« Tu es Yuki »).
   */
  const promptSystemeDuCanal = (conversationId: string, botRecu?: string): string => {
    const botId = botDuCanal(conversationId, botRecu);
    return promptRedacteurDuBot({
      botId,
      nom: nomDuBot(botId),
      personnalite: personnaliteDuBot(botId),
      autres: personnalitesDesAutresBots(botId),
      logger,
      memoire: memoirePromptRedacteur,
    });
  };

  /**
   * RÉDACTEUR d'une réponse distante — **COMMUN aux plateformes** (lot 21).
   *
   * ⚠️ Mêmes PORTES que le run local (`createRemoteRunTools` recalculé à chaque réponse),
   * même prompt, même politique d'outils : une seconde fabrique pour Discord aurait
   * dupliqué la politique d'outils, c'est-à-dire la seule chose qui décide de ce qu'un run
   * distant a le droit d'appeler.
   */
  /**
   * ⚠️ BOT DU TOUR d'une réponse distante : celui de l'ADAPTATEUR qui a reçu le
   * message (source fiable), sinon la propriété du canal, sinon le bot du run.
   */
  const botDuTourDistant = (conversationId: string, botRecu?: string): string =>
    botDuCanal(conversationId, botRecu);

  const chatReplyGenerator = createRemoteReplyGenerator({
    available: (conversationId, botId) => resolveAvail(botDuCanal(conversationId, botId)).isAvailable("light"),
    // ⚠️ FUSEAU des horodatages du fil de canal (`ui.timeZone`, défaut UTC),
    // relu à chaque réponse : le prompt ne dépend pas du fuseau du process et
    // reste comparable à Mattermost.
    timeZone: fuseauHorodatage,
    // ⚠️ Le nom du bot dépend de la PLATEFORME DU RUN (celle de la conversation), pas de
    // `chat.mode` : un salon Discord doit s'entendre appeler par le pseudo du bot Discord
    // même quand l'interface regarde Mattermost (`runPlatformOf`, `src/chat/reply/generate.ts`).
    // ⚠️ Et il dépend du bot PROPRIÉTAIRE de la CONVERSATION : un canal de `grolaf`
    // doit s'entendre appeler par SON pseudo, jamais par celui du bot du run.
    botName: (conversationId, botRecu) => {
      const botId = botDuCanal(conversationId, botRecu);
      const miroir = botId === botDuRun ? chatMirror : canauxBots?.miroirDe(botId);
      const pseudo = miroir?.bot().username;
      const retenu = (pseudo ?? "").trim();
      return retenu === "" ? nomDuBot(botId) : retenu;
    },
    // ⚠️ POLITIQUE PAR PLATEFORME : `toolAllowlistForChat` selon la plateforme DU RUN et
    // les DEUX réglages d'accès distant (`chat.remoteAgents`, `chat.remoteTools`), à
    // partir des MÊMES options que le host local. Ce n'est pas `chat.mode` qui décide :
    // un run né dans un salon Discord reste un run DISTANT même si l'interface affiche
    // Mattermost (et inversement). Les outils à approbation en sont RETIRÉS : une
    // approbation s'affiche dans l'interface web, jamais dans le canal
    // (`REMOTE_APPROVAL_REFUSAL`).
    runTools: (conversationId, onFileProduced, contexte) =>
      createRemoteRunTools({
        conversationId,
        chatMode: runPlatformOf(conversationId, config.getString("chat.mode") as ChatOriginMode),
        // ⚠️ ANTI-BOUCLE STRUCTURELLE : un tour RÉVEILLÉ par un rapport de tâche
        // (`contexte.origine === "job"`) n'a NI `delegate` NI les outils d'accès
        // distant. Ce n'est pas une consigne de prompt : le modèle ne peut pas
        // relancer un travail qu'il vient de recevoir, donc aucune redélégation en
        // boucle n'est possible. ⚠️ DÉCISION : un rapport est une DONNÉE — il ne doit
        // pas relancer du travail (ni délégation, ni génération d'image, ni
        // libraire, ni archive). Il garde seulement le SOCLE `toujours`
        // (lister/lire une pièce jointe, publier, envoyer un fichier déjà rattaché),
        // qui ne sort pas de la conversation.
        remoteAgents:
          config.getString("chat.remoteAgents") === "actives" && contexte.origine !== "job",
        // ⚠️ SECOND RÉGLAGE, INDÉPENDANT : image/consulter_workflow/libraire/archives.
        // « agents non + outils oui » est la configuration que l'utilisateur
        // demandait (génération d'image dans le canal sans délégation).
        remoteTools:
          config.getString("chat.remoteTools") === "actives" && contexte.origine !== "job",
        lightOptions: lightToolOptions,
        // ⚠️ PUBLICATION INTER-CANAL (décision A, 2026-11-02) : le périmètre
        // « canaux SUIVIS, même plateforme » est tenu par le PORT (une seule
        // définition, `portDePublication`) — le modèle ne peut pas le contourner. Un
        // canal hors miroir est refusé avec la marche à suivre (Configuration →
        // Conversation → « Discussions — Mattermost / Discord »), au lieu d'inventer
        // une validation humaine.
        // ⚠️ Le port est ENVELOPPÉ par le suivi du tour : ce que Yuki publie dans un
        // autre canal n'est PAS re-joint à sa réponse (sinon un fichier de tâche
        // apparaîtrait deux fois).
        channels: contexte.channelPosts.wrap(
          portDePublication(
            conversationId,
            mirrorPlatformOf(conversationId) ??
              (config.getString("chat.mode") === "discord" ? "discord" : "mattermost"),
            // ⚠️ LOT 36 (L5) : le bot qui PUBLIE est le PROPRIÉTAIRE du canal où le
            // run est né — jamais une constante : une conversation de `kohai` publie
            // avec les canaux de `kohai`. ⚠️ 2026-11-14 : l'adaptateur qui a reçu le
            // message DÉSIGNE ce bot (`contexte.botId`), avant la table de propriété
            // (remplie seulement à la première publication).
            botDuTourDistant(conversationId, contexte.botId),
          ),
        ),
        // ⚠️ ENVOI DE MESSAGE DANS CE CANAL (`envoyer_message`, 2026-11-04) : même
        // chemin de publication que l'accusé, l'image et la réponse finale —
        // `contexte.publierMessage` est la `ReplyProgress` du tour (file sérialisée,
        // ancrage au fil). Ce module ne fait qu'appliquer la BORNE de la plateforme
        // (la même que `publier_dans_canal`, `couperPourPlateforme`) puis publier.
        // ⚠️ ENVOI PROGRAMMÉ (`programmer_envoi`, lot 28) : le canal du run est la
        // cible par défaut, et le port borne tout (30 s minimum, 20 en attente, canaux
        // SUIVIS) — le modèle ne peut pas le contourner, et AUCUNE date n'est refusée
        // pour son éloignement (2026-11-22). Aucun modèle n'est appelé à l'heure dite :
        // le texte est FIGÉ.
        // ⚠️ AUDIT 2026-11-20 (①) : le port est celui du bot QUI A REÇU LE MESSAGE —
        // ses canaux suivis sont les SIENS (le canal de `grolaf` n'est pas dans le
        // miroir de la pile : c'était le refus systématique d'avant ce correctif).
        envoisProgrammes: portsPlanificationPour(
          botDuTourDistant(conversationId, contexte.botId),
        ).envoisProgrammes,
        // ⚠️ TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : groupe `toujours`. Depuis un
        // CANAL il n'y a pas de conversation locale à qui rendre le résultat ⇒ la tâche
        // est créée sans cible et son résultat tombe dans le fil « Déclencheurs » (le port
        // le DIT au modèle, qui ne peut donc pas promettre une réponse dans le canal).
        // ⚠️ AUDIT 2026-11-20 (①) : le service est celui du bot DEMANDEUR, donc la tâche
        // vit dans SON `sources.json` et c'est SON worker qui l'exécutera.
        planifierTache: portsPlanificationPour(
          botDuTourDistant(conversationId, contexte.botId),
        ).planifierTache,
        // ⚠️ Sans `publierMessage` (appelant sans publication intermédiaire), le port
        // n'est pas construit : la politique le signale comme non implémenté au lieu
        // de laisser un outil promettre une publication qui n'existe pas.
        ...(contexte.publierMessage !== undefined
          ? {
              messages: createReplyMessagePort({
                plateforme:
                  mirrorPlatformOf(conversationId) ??
                  (config.getString("chat.mode") === "discord" ? "discord" : "mattermost"),
                publier: contexte.publierMessage,
                logger,
              }),
            }
          : {}),
        // MÊMES ports d'image que le host local : le générateur ComfyUI et la
        // copie de l'image dans le store des fichiers de la conversation (le canal).
        // ⚠️ Pas d'`onImage` : l'image d'un run distant part sur le CANAL, pas dans
        // le fil de l'interface web (aucune conversation web n'est concernée).
        images: {
          generate: comfyGenerator.generate,
          archive: generatedImageFiles,
          workflows: {
            candidates: () => comfyWorkflows.candidates(),
            documentationOf: (name: string) => comfyWorkflows.get(name)?.documentation ?? "",
          },
          // ⚠️ Capacité VISION relue à CHAQUE appel : sans « image » dans `input`, le
          // SDK remplacerait l'image jointe par « (tool image omitted…) » et le modèle
          // croirait l'avoir vue.
          receivesImages: () => llmRouting(config, botDuTourDistant(conversationId, contexte.botId)).effective.light.vision,
        },
        // MÊME port de fichiers que le host local : `lister_fichiers`/`lire_fichier`
        // travaillent sur la conversation FORCÉE (le canal), jamais sur la session
        // éphémère du run.
        files: filesService,
        vision: {
          // Référence RELUE à chaud (le modèle peut changer sans redémarrage).
          modelLabel: () => liveLightReference(botDuTourDistant(conversationId, contexte.botId)),
          imagesSupported: () => llmRouting(config, botDuTourDistant(conversationId, contexte.botId)).effective.light.vision,
          // ⚠️ REPLI : `lire_fichier` d'un run distant DÉCRIT l'image quand le
          // modèle du run ne la voit pas (même describer qu'en conversation).
          describer: () => visionDescriber,
        },
        onFileProduced,
        // ⚠️ OUTILS DES DEUX GROUPES : `createRemoteRunTools` ne construit les outils du
        // groupe `agents` que sous `chat.remoteAgents = actives`, et ceux du groupe
        // `outils` que sous `chat.remoteTools = actives` (l'image comprise). Les ports
        // sont fournis dans les deux cas — aucune seconde implémentation, donc aucun
        // garde-fou parallèle à maintenir.
        // ⚠️ LOT 40 : l'annuaire est celui du bot PROPRIÉTAIRE du canal (le même
        // que la délégation ci-dessous). Un agent autorisé pour un autre bot ne
        // doit pas apparaître dans `lister_agents` de ce run-là.
        ...(directoriesAgents
          ? {
              agents: directoriesAgents.pour(
                botDuTourDistant(conversationId, contexte.botId),
              ),
            }
          : {}),
        ...(secretStore ? { secrets: secretStore } : {}),
        // ⚠️ DÉLÉGATION : les jobs créés depuis un canal sont rattachés au CANAL
        // (`channelScopedDelegation`, `src/pi/sdk/remote-run-tools.ts`) et leur
        // rapport RÉVEILLE Yuki dans ce canal (`createChannelAwareWaker`, plus bas) :
        // ce n'est pas le serveur qui publie, c'est SON tour.
        // ⚠️ LOT 36 (L11) : le port est celui du bot PROPRIÉTAIRE du canal (L5) —
        // un job né dans un canal de `kohai` lui appartient, et son rapport le
        // réveille LUI (pas le bot du run).
        ...(() => {
          if (delegation === undefined) return {};
          const proprietaire = botDuTourDistant(conversationId, contexte.botId);
          const port = delegationPourBot(proprietaire) ?? delegation;
          return port !== undefined ? { delegation: port } : {};
        })(),
        ...(heritageStore ? { heritage: heritageStore } : {}),
        ...(conversationArchive ? { conversationArchive } : {}),
        ...(remoteLibrarian ? { librarian: remoteLibrarian } : {}),
        // ⚠️ `envoyer_fichier` : le fichier doit ARRIVER DANS LE CANAL, pas
        // seulement dans l'interface web — sans post, l'outil ne servirait à rien
        // pour la personne qui parle dans le canal.
        filesSend: filesService,
        onFileSent: (file) => {
          void envoyerDansCanal(conversationId, `Fichier : « ${file.name} »`, [file.id]).catch(
            (error: unknown) => {
              logger.warn("chat.file_sent.failed", {
                conversation: conversationId,
                fichier: file.id,
                error: messageOf(error),
              });
            },
          );
        },
        logger,
      }),
    createWriter: (run, conversationId, botRecu) =>
      chatWriter(
        // ⚠️ IDENTITÉ + PERSONNALITÉ du bot PROPRIÉTAIRE du canal. La constante
        // commune (« Tu es Yuki ») a été retirée : c'est elle qui faisait répondre
        // « je suis Yuki » à `grolaf` dans son propre canal (2026-11-14).
        promptSystemeDuCanal(conversationId, botRecu),
        // ⚠️ BORNE DU TOUR, dérivée de la POLITIQUE du run (relue à chaque réponse) :
        //  - base = « rédaction (`CHAT_REPLY_TIMEOUT_MS`) + une génération
        //    (`images.timeoutMs`, plafond de sécurité relu à chaque réponse) », comme
        //    avant — la valeur suit donc un changement dans `/config` ;
        //  - relevée au moins jusqu'à la borne des outils longs AUTORISÉS INLINE,
        //    calculée par `createRemoteRunTools` (`channelTurnTimeoutMs`,
        //    `src/llm/tool-policy.ts`) : sous `chat.remoteAgents = desactive` (le
        //    DÉFAUT), `generer_image` s'exécute DANS le tour — sans cette levée, il
        //    serait coupé en plein vol, ce qui était le défaut d'origine.
        () =>
          Math.max(
            CHAT_REPLY_TIMEOUT_MS + config.getNumber("images.timeoutMs"),
            run.inlineLongToolBudgetMs ?? 0,
          ),
        "réponse",
        run,
        botDuCanal(conversationId, botRecu),
      ),
    // ⚠️ MESURE de l'accusé : `chat.progress.ack` porte sa SOURCE (`modele`/`repli`),
    // jamais son texte (voir `src/chat/reply/progress.ts`).
    logger,
  });

  /**
   * PIÈCES JOINTES entrantes préparées pour le MODÈLE — **COMMUN aux plateformes**.
   *
   * ⚠️ Seul le CACHE change (chaque plateforme télécharge à sa façon) : la politique de
   * vision, les bornes et les `notes` sont ceux de `src/chat/attachments.ts`.
   */
  const readChatImages = async (
    cache: ChatAttachmentCache,
    input: { conversationId: string; message: RemoteMessage },
    botId = botDuCanal(input.conversationId),
  ) => {
    const prepared = await prepareMessageImages({
      cache,
      conversationId: input.conversationId,
      message: input.message,
      maxBytes: config.getNumber("files.imageMaxBytes"),
      maxWireBytes: config.getNumber("files.imageMaxWireBytes"),
      resize: sdkVisionImageResizer,
    });
    if (prepared.notes.length > 0) {
      logger.warn("chat.attachments.skipped", {
        conversation: input.conversationId,
        notes: prepared.notes.length,
      });
    }
    // ⚠️ VISION DE REPLI (2026-11-16) — MÊME décision que la conversation
    // locale (`planVision`) : si le modèle de discussion VOIT les images, rien
    // ne change (aucun appel, aucun coût). S'il ne les voit pas et qu'un repli
    // est configuré, l'image est DÉCRITE par le modèle de repli et la
    // description rejoint les `notes` du prompt — le rédacteur ne reçoit jamais
    // un bloc image qu'il ne verrait pas.
    const decision = planVision({
      modeleVoitLesImages: llmRouting(config, botId).effective.light.vision,
      nombreImages: prepared.images.length,
      repliConfigure: visionRepliConfigure(),
    });
    if (decision === "garder") return prepared;
    if (decision === "refuser") {
      // Aucun repli : comportement d'origine, mais DIT (jamais une image
      // silencieusement jetée par le SDK).
      const modele = liveLightReference(botId);
      return {
        images: [],
        notes: [...prepared.notes, messageSansVisionSansRepli(modele)],
      };
    }
    const description = await visionDescriber(prepared.images);
    if (description.kind === "described") {
      return {
        images: [],
        notes: [
          ...prepared.notes,
          blocDescriptionVision({
            modele: description.modele,
            descriptions: description.descriptions,
            ignorees: description.ignorees,
          }),
        ],
      };
    }
    return {
      images: [],
      notes: [
        ...prepared.notes,
        blocEchecVisionRepli(
          description.kind === "failed"
            ? description.message
            : "aucun modèle de vision de repli n'est configuré",
        ),
      ],
    };
  };

  /**
   * JUGE du mode `auto` — **COMMUN aux plateformes** (lot 21).
   *
   * ⚠️ Un seul juge pour Mattermost ET Discord : la décision « ce message s'adresse-t-il à
   * Yuki ? » est la même, et en écrire deux aurait fait diverger le prompt et le modèle.
   */
  const chatJudge: ChatReplyJudge = async ({ message, channelTitle, botId: botRecu }) => {
    if (!resolveAvail(botDuCanal(message.conversationId, botRecu)).isAvailable("light")) {
      // ⚠️ Jamais muet : un juge indisponible est DIT (et la décision `auto`
      // retombe sur la CITATION explicite, `decideReply`).
      logger.warn("chat.juge.indisponible", {
        conversation: message.conversationId,
        consequence:
          "le mode « auto » ne peut pas juger : seuls les messages qui CITENT le bot sont traités",
      });
      return false;
    }
    // ⚠️ Le JUGE appartient au bot PROPRIÉTAIRE du canal : sa question nomme CE bot
    // (« s'adresse-t-il à grolaf ? ») et son contexte récent vient de SON miroir.
    // Un juge du bot du run répondait à la question d'un autre bot, dans le fil d'un
    // autre : même famille de bug que le rédacteur (2026-11-14).
    const botId = botDuCanal(message.conversationId, botRecu);
    const miroir = botId === botDuRun ? chatMirror : canauxBots?.miroirDe(botId);
    const writer = chatWriter(
      chatJudgeSystemPrompt({ botName: nomDuBot(botId) }),
      CHAT_JUDGE_TIMEOUT_MS,
      "juge", undefined, botId,
    );
    const answer = await writer(
      buildJudgePrompt({
        channelTitle,
        message,
        botName: nomDuBot(botId),
        recent: (miroir ?? chatMirror)
          .messages(message.conversationId)
          .filter((item) => item.remoteId !== message.remoteId)
          .slice(-4),
      }),
    );
    return parseJudgeAnswer(answer);
  };

  /**
   * URL MATTERMOST EFFECTIVE d'un bot : la clé PAR BOT prime, l'ancienne valeur
   * du miroir sert de REPLI.
   *
   * ⚠️ CE QUE CE HELPER FERME (demande utilisateur du 2026-11-13 : « il y a pas
   * d'option pour rentrer l'adresse du serveur mattermost ») : jusqu'ici l'URL
   * venait d'UNE seule valeur GLOBALE, `ChatMirrorStore.baseUrl()`
   * (`src/chat/mirror/store.ts:393`, persistée dans `<state>/chat-mirror.json`,
   * écrite par `PUT /api/chat/mattermost` → `setBaseUrl`, store.ts:494). Deux
   * bots visant deux instances auto-hébergées n'avaient donc AUCUN moyen d'être
   * distingués — et le panneau « Plateformes » d'un bot n'exposait même pas le
   * champ. La règle de précédence elle-même vit dans
   * `src/chat/mattermost/url-bot.ts` (testable sans SDK).
   *
   * ⚠️ LOT 46 — « PAR BOT » VEUT DIRE PAR BOT, JAMAIS « LE BOT COURANT » :
   * l'adresse ET le jeton sont désormais résolus ENSEMBLE, par
   * `cablageMattermostBot` (même module), pour UN bot nommé. Deux bots qui
   * visent deux instances auto-hébergées doivent pouvoir être connectés EN MÊME
   * TEMPS : un adaptateur qui lirait une adresse résolue au démarrage, ou le
   * miroir de « la pile », ferait converger les deux bots sur le MÊME serveur.
   */
  /** Câblage Mattermost du bot de la PILE : son overlay, son miroir, son jeton. */
  const cablageMattermostPile: CablageMattermostBot = cablageMattermostBot({
    botId: botDuRun,
    urlDuBot: () => config.getString("chat.mattermost.url"),
    miroir: chatMirror,
    lookup: (nom) => secretStore?.lookup(nom),
  });

  // Client MATTERMOST (lot 2) : REST + temps réel + miroir. ⚠️ Le JETON ne sort
  // JAMAIS d'ici (coffre `YUKI_CHAT_<BOT>__MATTERMOST`, lu à chaque appel) et il
  // n'est ni journalisé ni renvoyé par une route.
  const mattermost: MattermostChatAdapter = new MattermostChatAdapter({
    // ⚠️ LE BOT DE CE MOTEUR (bot de la pile) : ses réponses portent SON identité.
    botId: botDuRun,
    // ⚠️ URL ET JETON DU MÊME BOT (câblage ci-dessus) : les résoudre séparément
    // enverrait le jeton d'un compte au serveur d'un autre.
    baseUrl: () => cablageMattermostPile.url(),
    token: () => cablageMattermostPile.jeton(),
    store: chatMirror,
    logger,
    // ⚠️ PIÈCES JOINTES : le store de Yuki est la SEULE source d'octets d'un envoi
    // (aucune lecture disque directe). C'est lui qui porte l'image produite par
    // `generer_image` (copiée dans le store, `src/files/generated.ts`).
    files: filesStore,
    // ⚠️ Borne d'envoi : `MM_MAX_UPLOAD_BYTES` (100 Mo = défaut Mattermost depuis la
    // 5.33). Une instance bridée refuse en `413` : ce refus est ANNONCÉ dans le canal,
    // jamais contourné, et le texte part quand même.
    // Le générateur et le juge ne sont câblés que si un modèle léger est disponible :
    // sans lui, la décision `auto` rend « juge indisponible » et le rédacteur refuse
    // explicitement — on ne publie jamais une réponse inventée.
    judge: chatJudge,
    // RÉDACTION avec OUTILS (lot 20) : le câblage vit dans
    // `createRemoteReplyGenerator` (testable de bout en bout). Ici, on ne fournit
    // que les PORTES : disponibilité du modèle, nom du bot, POLITIQUE du run
    // (recalculée à chaque réponse) et écrivain SDK.
    generateReply: chatReplyGenerator,
    // ⚠️ IMAGES ENTRANTES : téléchargées SEULEMENT ici (à la demande), jamais pendant la
    // synchronisation, et seulement si le fichier est référencé par un message de CE
    // canal (garde de sûreté de `MattermostAttachmentCache`). La politique de vision est
    // celle, PARTAGÉE, de `src/files/vision.ts`.
    readImages: (input) => readChatImages(mattermostAttachments, input),
  });
  // Le registre rend l'adaptateur au transport et à `GET /api/chat/status`.
  registerAdapterProvider("mattermost", () => mattermost);

  /**
   * CACHE des PIÈCES JOINTES Mattermost (téléchargement À LA DEMANDE).
   *
   * ⚠️ UNE seule instance, qui réutilise le client REST de l'adaptateur : même débit,
   * même backoff, et un même `file_id` n'est téléchargé qu'UNE fois (bornes mémoire :
   * 32 pièces / 48 Mio). La garde d'appartenance (le fichier doit être référencé par un
   * message d'un canal SUIVI) est revérifiée à chaque lecture, cache compris.
   */
  const mattermostAttachments: MattermostAttachmentCache = new MattermostAttachmentCache({
    client: mattermost.rest,
    store: chatMirror,
    logger,
    // ⚠️ Borne de TÉLÉCHARGEMENT (20 Mio par défaut) : c'est elle qui évite d'accumuler
    // un fichier démesuré en mémoire. La politique de VISION borne ensuite ce qui part
    // réellement au modèle (`files.imageMaxBytes` / `files.imageMaxWireBytes`).
    maxBytes: () => MM_MAX_DOWNLOAD_BYTES,
  });

  /**
   * Port MATTERMOST de la page `/config → Conversation → « Discussions — Mattermost »`.
   *
   * ⚠️ Le jeton est ÉCRIT ici et n'en ressort jamais : `tokenConfigured()` est un
   * booléen, jamais la valeur, jamais un préfixe. Une fois enregistré, le jeton ne peut
   * plus être relu depuis l'interface — seulement remplacé.
   */
  /**
   * EFFACE un jeton du coffre (débranchement / suppression d'une connexion).
   *
   * ⚠️ Le coffre SAIT supprimer (`SecretStore.delete`, `src/secrets/store.ts:146`) :
   * aucune extension d'API n'a été nécessaire. L'erreur d'un coffre verrouillé est
   * PROPAGÉE (la route la rend en 502) : on ne prétend jamais avoir effacé un jeton
   * qu'on n'a pas pu effacer.
   *
   * ⚠️ LOT 46 — PLUSIEURS NOMS : le jeton d'un bot se lit sous PLUSIEURS noms
   * (`nomsSecretsChat` : le sien, puis l'ancien nom d'instance pour `yuki`). N'en
   * effacer qu'un laisserait l'autre lisible : la route dirait « débranché » avec
   * un jeton toujours posé, et la connexion suivante se referait sans rien dire.
   */
  const effacerJeton = (noms: string | readonly string[]): void => {
    if (!secretStore) return;
    let efface = false;
    for (const nom of typeof noms === "string" ? [noms] : noms) {
      // `delete` lève si le coffre est verrouillé : c'est voulu, et remonté plus haut.
      if (secretStore.delete(nom)) efface = true;
    }
    if (efface) refreshSecretValues();
  };

  const mattermostPort: ChatMattermostPort = {
    // ⚠️ L'URL du bot DEMANDÉ (ici : celui de la pile, le seul que servent les
    // routes d'instance `/api/chat/**`), jamais une valeur résolue au démarrage.
    baseUrl: () => cablageMattermostPile.url(),
    tokenConfigured: () =>
      cablageMattermostPile.nomsJeton().some((nom) => secretStore?.has(nom) === true),
    /**
     * ⚠️ L'ANCIEN PARAMÈTRE RESTE, TEL QUEL — C'EST LUI QUI SERT DE DÉFAUT.
     *
     * C'est la route `PUT /api/chat/mattermost` (bot de la pile) et le bouton
     * « Enregistrer l'URL » de `/config → Conversation → Discussions — Mattermost` :
     * depuis le lot 18 ils écrivent `chat-mirror.json` → `baseUrl`, et c'est ce
     * chemin de lecture que la connexion utilise. Le changer aurait fait perdre
     * la valeur d'une instance déjà configurée (elle serait devenue inopérante
     * sans que personne ne l'ait demandé).
     *
     * Ce qui est AJOUTÉ, et seulement ajouté : la clé PAR BOT `chat.mattermost.url`
     * (overlay du bot, panneau « Plateformes » de `/bots?b=<bot>`), qui PRIME sur
     * cette valeur commune. Elle n'est écrite QUE là : deux écritures pour une
     * même adresse finiraient par diverger.
     *
     * ⚠️ LOT 46 — L'ÉCRITURE VISE LE MIROIR DU BOT DEMANDÉ (son câblage), jamais
     * « le miroir du run » : c'est cette propriété qui garantit qu'enregistrer
     * l'ancienne URL d'un bot ne déplace pas un AUTRE bot vers ce serveur.
     */
    saveBaseUrl: (url) => cablageMattermostPile.enregistrerUrlHistorique(url),
    saveToken: (token) => {
      if (!secretStore) {
        throw new Error(
          "Le coffre de secrets n'est pas disponible : le jeton Mattermost ne peut pas " +
            "être enregistré (redémarrez avec le volume `state` accessible).",
        );
      }
      // ⚠️ Sous le nom PROPRE du bot (celui que lit l'adaptateur en premier, et
      // celui que l'interface affiche) : écrire sous un nom d'instance quand un nom
      // par bot existe déjà ferait enregistrer un jeton… jamais utilisé.
      secretStore.set(nomSecretChat(botDuRun, "mattermost"), token, "Jeton du bot Mattermost");
      // La liste de rédaction du journal est rafraîchie immédiatement : le jeton ne
      // pourra même pas apparaître dans une ligne de journal ultérieure.
      refreshSecretValues();
    },
    connect: () => mattermost.connect(),
    // ⚠️ DÉBRANCHER : la synchro s'arrête POUR DE VRAI (WebSocket fermé, balayeur
    // arrêté — `adapter.disconnect()`), puis le jeton est effacé du coffre. Le miroir
    // n'est PAS touché : ses conversations restent lisibles, et remettre le jeton suffit.
    deconnecter: async () => {
      await mattermost.disconnect();
      effacerJeton(cablageMattermostPile.nomsJeton());
    },
    miroir: () => chatMirror.statsOf("mattermost"),
    supprimerMiroir: () => chatMirror.purgePlatform("mattermost"),
    view: () => {
      const canaux = Object.entries(chatMirror.records())
        .filter(([, record]) => record.platform === "mattermost")
        .map(([id, record]) => ({
          id,
          titre: record.title,
          messageCount: record.messageCount,
          ...(record.replyMode !== undefined ? { replyMode: record.replyMode } : {}),
          // ⚠️ Valeurs EFFECTIVES : l'interface coche l'option réellement active.
          replyStyle: effectiveReplyStyle(record),
          quoteAuthor: effectiveQuoteAuthor(record),
          backfillFait: record.backfillDone,
          historiqueAnterieur:
            record.historiqueAnterieur === true || record.borneAtteinte === true,
        }));
      return {
        url: cablageMattermostPile.url(),
        // ⚠️ INTERRUPTEUR de l'instance (`chat.mattermost.enabled`, réglage du bot
        // de la pile) : c'est lui qui autorise — ou non — la connexion.
        active: config.getString("chat.mattermost.enabled") === "on",
        // ⚠️ LOT 36 (L10) : le nom PAR BOT est accepté (`YUKI_CHAT_YUKI__MATTERMOST`),
        // l'ancien nom restant valable pour `yuki`.
        jetonEnregistre: nomsSecretsChat(botDuRun, "mattermost").some(
          (nom) => secretStore?.has(nom) === true,
        ),
        jetonsBots: jetonsParBot("mattermost"),
        plateforme: mattermost.status(),
        synchronisation: mattermost.syncStatus(),
        miroir: chatMirror.statsOf("mattermost"),
        canaux,
      };
    },
    replySettings: (conversationId) => mattermost.replySettings(conversationId),
    applyReplySettings: (conversationId, patch) =>
      chatMirror.setReplySettings(conversationId, patch),
  };

  // Client DISCORD (lot 21) : REST + passerelle + miroir, MÊME modèle que Mattermost.
  // ⚠️ Le JETON ne sort JAMAIS d'ici (coffre `YUKI_CHAT_<BOT>__DISCORD`, lu à chaque
  // appel) : il n'est ni journalisé, ni renvoyé par une route, ni envoyé au CDN lors d'un
  // téléchargement de pièce jointe. ⚠️ Comme pour Mattermost, il se lit sous TOUS les
  // noms acceptés pour CE bot — jamais un nom d'instance en dur.
  const discord: DiscordChatAdapter = new DiscordChatAdapter({
    // ⚠️ LE BOT DE LA PILE : l'adaptateur dit à qui il appartient (voir `botId`).
    botId: botDuRun,
    token: () => jetonChatDeBot((nom) => secretStore?.lookup(nom), botDuRun, "discord"),
    store: chatMirror,
    logger,
    // Serveur suivi : `""` = tous les serveurs du bot (défaut, voir le schéma).
    guildId: () => config.getString("chat.discord.guildId"),
    // ⚠️ Borne d'ENVOI par fichier, relue à chaque message (défaut 8 Mio, plafond 25 Mio).
    maxUploadBytes: () => config.getNumber("chat.discord.maxUploadBytes"),
    // ⚠️ MÊMES fabriques que Mattermost : un générateur par plateforme aurait dupliqué la
    // politique d'outils et le prompt.
    judge: chatJudge,
    generateReply: chatReplyGenerator,
    files: filesStore,
    readImages: (input) => readChatImages(discordAttachments, input),
  });
  registerAdapterProvider("discord", () => discord);

  /**
   * CACHE des PIÈCES JOINTES Discord (téléchargement À LA DEMANDE).
   *
   * ⚠️ Aucun appel d'API pour LISTER : Discord fournit le nom, la taille, le type et
   * l'URL dans le message. Le téléchargement se fait sur le CDN, SANS le jeton, et
   * seulement pour un fichier déjà référencé par un message d'un canal suivi.
   */
  const discordAttachments: ChatAttachmentCache = new ChatAttachmentCache({
    port: discordAttachmentPort(discord.rest),
    store: chatMirror,
    logger,
    maxBytes: () => DISCORD_MAX_DOWNLOAD_BYTES,
  });

  /**
   * Port DISCORD de la page `/config → Conversation → « Discussions — Discord »`.
   *
   * ⚠️ Comme pour Mattermost : le jeton est ÉCRIT ici et n'en ressort jamais
   * (`tokenConfigured()` est un booléen). Les réglages scalaires (serveur, borne d'envoi)
   * vivent dans la configuration, pas dans le miroir.
   */
  const discordPort: ChatDiscordPort = {
    guildId: () => config.getString("chat.discord.guildId"),
    saveGuildId: (guildId) => {
      config.update({ "chat.discord.guildId": guildId });
    },
    maxUploadBytes: () => config.getNumber("chat.discord.maxUploadBytes"),
    saveMaxUploadBytes: (bytes) => {
      config.update({ "chat.discord.maxUploadBytes": Math.trunc(bytes) });
    },
    tokenConfigured: () =>
      nomsSecretsChat(botDuRun, "discord").some((nom) => secretStore?.has(nom) === true),
    saveToken: (token) => {
      if (!secretStore) {
        throw new Error(
          "Le coffre de secrets n'est pas disponible : le jeton Discord ne peut pas être " +
            "enregistré (redémarrez avec le volume `state` accessible).",
        );
      }
      // ⚠️ Sous le nom PROPRE du bot (cf. Mattermost : un nom d'instance n'est qu'un
      // REPLI de lecture).
      secretStore.set(nomSecretChat(botDuRun, "discord"), token, "Jeton du bot Discord");
      refreshSecretValues();
    },
    connect: () => discord.connect(),
    // ⚠️ MÊME contrat que Mattermost : la synchro s'arrête (passerelle fermée, balayeur
    // arrêté), le jeton est effacé, le miroir reste.
    deconnecter: async () => {
      await discord.disconnect();
      effacerJeton(nomsSecretsChat(botDuRun, "discord"));
    },
    miroir: () => chatMirror.statsOf("discord"),
    supprimerMiroir: () => chatMirror.purgePlatform("discord"),
    view: () => {
      const canaux = Object.entries(chatMirror.records())
        .filter(([, record]) => record.platform === "discord")
        .map(([id, record]) => ({
          id,
          titre: record.title,
          messageCount: record.messageCount,
          ...(record.replyMode !== undefined ? { replyMode: record.replyMode } : {}),
          replyStyle: effectiveReplyStyle(record),
          quoteAuthor: effectiveQuoteAuthor(record),
          backfillFait: record.backfillDone,
          historiqueAnterieur:
            record.historiqueAnterieur === true || record.borneAtteinte === true,
        }));
      const intent = discord.messageContentIntent();
      return {
        guildId: config.getString("chat.discord.guildId"),
        maxUploadBytes: config.getNumber("chat.discord.maxUploadBytes"),
        intentMessageContent: intent === undefined ? null : intent,
        active: config.getString("chat.discord.enabled") === "on",
        jetonEnregistre: nomsSecretsChat(botDuRun, "discord").some(
          (nom) => secretStore?.has(nom) === true,
        ),
        jetonsBots: jetonsParBot("discord"),
        plateforme: discord.status(),
        synchronisation: discord.syncStatus(),
        miroir: chatMirror.statsOf("discord"),
        canaux,
      };
    },
    replySettings: (conversationId) => discord.replySettings(conversationId),
    applyReplySettings: (conversationId, patch) =>
      chatMirror.setReplySettings(conversationId, patch),
  };

  // ── LOT 36 (L10) : UN JETON ET UN ADAPTATEUR DE PLATEFORME PAR BOT ────────
  /**
   * ⚠️ CE QUE CE BLOC FERME : jusqu'ici le jeton (`YUKI_CHAT_MATTERMOST`) et
   * l'adaptateur étaient UNIQUES. Deux bots ne pouvaient donc pas être connectés
   * à la même plateforme, et deux bots qui recopiaient le même jeton auraient
   * répondu DEUX FOIS au même message.
   *
   * Trois choses, dans cet ordre :
   *  1. RÉSOLUTION des jetons par bot (`YUKI_CHAT_<BOT>__<PLATEFORME>`, l'ancien
   *     nom restant accepté pour `yuki`) — un conflit de VALEUR écarte les deux
   *     bots et le dit ;
   *  2. un ADAPTATEUR par (bot, plateforme), avec SON miroir et SON jeton ;
   *     celui du bot de la pile reste l'objet construit plus haut (`===`) ;
   *  3. connexion des bots secondaires (`connecterTout`, la pile est connectée
   *     juste après par le code d'avant, inchangé).
   *
   * ⚠️ Sans JETON ou sans INTERRUPTEUR (`chat.<plateforme>.enabled = on`), un bot
   * n'a AUCUN adaptateur pour cette plateforme : il reste en local, qui n'est pas
   * un réglage. C'est le cas « un bot mattermost et un bot local ».
   */
  const jetonsChat: ResolutionJetonsChat = resoudreJetonsChatBots({
    bots: [botDuRun, ...bots.aDemarrer.map((entree) => entree.id)],
    lookup: (nom) => secretStore?.lookup(nom),
    /**
     * ⚠️ INTERRUPTEUR PAR (bot, plateforme) — `chat.<plateforme>.enabled` du bot.
     *
     * C'est ICI que se joue « un jeton posé n'active pas la plateforme à lui
     * seul » : une plateforme `off` ne résout aucun jeton, donc `AdaptateursChatBots`
     * ne construit aucun adaptateur pour elle et aucune connexion n'est ouverte.
     * ⚠️ Le LOCAL ne passe pas par là : il n'est pas un adaptateur distant, il
     * est toujours disponible.
     */
    active: (botId, plateforme) =>
      (configsBots.get(botId) ?? config).getString(`chat.${plateforme}.enabled`) === "on",
    logger,
  });
  /**
   * État des jetons PAR BOT pour l'interface (`/config → Conversation`) : le NOM
   * du secret et « posé / absent ». ⚠️ Jamais une valeur, jamais un préfixe.
   *
   * ⚠️ « posé » se lit dans le COFFRE, pas dans la résolution : depuis 2026-11-10
   * une plateforme désactivée (`chat.<plateforme>.enabled = off`) ne résout plus
   * son jeton. Confondre les deux ferait afficher « aucun jeton » alors que le
   * secret existe — exactement le cas « jeton posé, plateforme désactivée ».
   */
  const jetonsParBot = (
    plateforme: PlateformeChat,
  ): { botId: string; nom: string; configure: boolean }[] => {
    const ids = new Set<string>([botDuRun, ...bots.aDemarrer.map((entree) => entree.id)]);
    for (const botId of jetonsChat.jetons.keys()) ids.add(botId);
    return [...ids].map((botId) => ({
      botId,
      nom: nomSecretChat(botId, plateforme),
      configure: nomsSecretsChat(botId, plateforme).some(
        (nom) => secretStore?.has(nom) === true,
      ),
    }));
  };
  for (const conflit of jetonsChat.conflits) {
    logger.warn("chat.jetons.refus", { plateforme: conflit.plateforme, raison: conflit.raison });
  }

  /** Construit l'adaptateur D'UN bot : son miroir, son jeton, ses pièces jointes. */
  const creerAdaptateurChat = (
    jeton: { botId: string; plateforme: string; nom: string },
  ): MattermostChatAdapter | DiscordChatAdapter => {
    const miroir = canauxBots?.miroirDe(jeton.botId);
    if (miroir === undefined) {
      // ⚠️ Sans miroir, publier reviendrait à écrire chez un autre bot : on refuse.
      throw new Error(
        `Le miroir de discussion du bot « ${jeton.botId} » est indisponible : ` +
          "aucun adaptateur n'a été construit pour lui.",
      );
    }
    const configBot = (): ConfigRuntime => configsBots.get(jeton.botId) ?? config;
    const token = (): string | undefined => secretStore?.lookup(jeton.nom);
    if (jeton.plateforme === "mattermost") {
      /**
       * ⚠️ LOT 46 — CÂBLAGE PAR BOT : adresse ET jeton de CE bot, et de lui seul.
       * L'adresse vient de SON overlay (`chat.mattermost.url`) avec repli sur SON
       * miroir (`canauxBots.miroirDe(botId)` → `<state>/bots/<id>/chat-mirror.json`),
       * jamais de la valeur de la pile : deux bots visent alors deux serveurs
       * Mattermost DIFFÉRENTS, en même temps.
       */
      const cablage = cablageMattermostBot({
        botId: jeton.botId,
        urlDuBot: () => configBot().getString("chat.mattermost.url"),
        miroir,
        lookup: (nom) => secretStore?.lookup(nom),
      });
      // ⚠️ Cache de pièces jointes PAR BOT : il réutilise le client REST de CET
      // adaptateur (donc SON jeton), jamais celui d'un autre bot.
      const porte: { cache?: MattermostAttachmentCache } = {};
      const adaptateur = new MattermostChatAdapter({
        baseUrl: () => cablage.url(),
        token: () => cablage.jeton(),
        store: miroir,
        logger,
        files: filesStore,
        // ⚠️ LE BOT DE CET ADAPTATEUR : ses réponses sont rédigées, jugées et
        // outillées POUR LUI (personnalité, canaux, délégation, agents). Sans ce
        // champ, un canal sans propriétaire enregistré répondait avec Yuki.
        botId: jeton.botId,
        judge: chatJudge,
        generateReply: chatReplyGenerator,
        readImages: (input) => {
          const cache = porte.cache;
          if (cache === undefined) throw new Error("Cache des pièces jointes non initialisé.");
          return readChatImages(cache, input, jeton.botId);
        },
      });
      porte.cache = new MattermostAttachmentCache({
        client: adaptateur.rest,
        store: miroir,
        logger,
        maxBytes: () => MM_MAX_DOWNLOAD_BYTES,
      });
      return adaptateur;
    }
    const porte: { cache?: ChatAttachmentCache } = {};
    const adaptateur = new DiscordChatAdapter({
      token,
      store: miroir,
      logger,
      guildId: () => configBot().getString("chat.discord.guildId"),
      maxUploadBytes: () => configBot().getNumber("chat.discord.maxUploadBytes"),
      // ⚠️ LE BOT DE CET ADAPTATEUR — même raison que pour Mattermost : ses
      // réponses (identité, personnalité, outils, délégation) sont les SIENNES.
      botId: jeton.botId,
      judge: chatJudge,
      generateReply: chatReplyGenerator,
      files: filesStore,
      readImages: (input) => {
        const cache = porte.cache;
        if (cache === undefined) throw new Error("Cache des pièces jointes non initialisé.");
        return readChatImages(cache, input, jeton.botId);
      },
    });
    porte.cache = new ChatAttachmentCache({
      port: discordAttachmentPort(adaptateur.rest),
      store: miroir,
      logger,
      maxBytes: () => DISCORD_MAX_DOWNLOAD_BYTES,
    });
    return adaptateur;
  };

  const adaptateursChat = new AdaptateursChatBots<MattermostChatAdapter | DiscordChatAdapter>({
    botDuRun,
    resolution: jetonsChat,
    // ⚠️ Le bot de la PILE garde les adaptateurs d'avant, par IDENTITÉ : les
    // routes d'instance, `getAdapter` et `getSubsystems` les servent inchangés.
    existants: new Map<string, MattermostChatAdapter | DiscordChatAdapter>([
      [cleAdaptateur(botDuRun, "mattermost"), mattermost],
      [cleAdaptateur(botDuRun, "discord"), discord],
    ]),
    creer: creerAdaptateurChat,
    // ⚠️ Empreinte de connexion (URL + jeton) lue dès la CONSTRUCTION : sans elle,
    // le premier rafraîchissement ne saurait pas qu'un bot a été déplacé vers un
    // autre serveur entre-temps, et il resterait branché à l'ancien.
    empreinte: (jeton) => empreinteConnexion(jeton.botId, jeton.plateforme),
    logger,
  });

  // ── LOT 48 : LES PLATEFORMES S'APPLIQUENT (VRAIMENT) À CHAUD ──────────────
  /**
   * ⚠️ BUG CORRIGÉ (signalement du 2026-11-14 : « j'ai activé Mattermost sur un bot,
   * il apparaît absent et aucun canal n'apparaît ») : les adaptateurs n'étaient
   * construits qu'UNE fois, au démarrage. `chat.<plateforme>.enabled` et
   * `chat.mattermost.url` portent pourtant `apply: "hot"` — l'interface affichait
   * donc « à chaud » alors que rien ne se connectait avant un redémarrage.
   *
   * Ce port est LA couture unique : les routes de configuration et de secrets
   * (`PUT /api/config`, `PUT /api/bots/<id>/config`, `POST /api/secrets`) l'appellent
   * APRÈS l'écriture. Il crée l'adaptateur, ouvre la connexion, ferme ce qui vient
   * d'être éteint, et RECONNECTE quand l'URL ou le jeton change.
   */
  /** Miroir de discussion d'un bot (celui du run est construit plus haut). */
  const miroirDuBot = (botId: string) =>
    botId === botDuRun ? chatMirror : canauxBots?.miroirDe(botId);

  /**
   * Empreinte de connexion d'une paire : `URL` + `JETON` (+ serveur Discord).
   * ⚠️ Elle est COMPARÉE, jamais journalisée ni renvoyée : elle contient le jeton.
   */
  function empreinteConnexion(botId: string, plateforme: PlateformeChat): string {
    const configBot = configsBots.get(botId) ?? config;
    const miroir = miroirDuBot(botId) ?? chatMirror;
    if (plateforme === "mattermost") {
      const cablage = cablageMattermostBot({
        botId,
        urlDuBot: () => configBot.getString("chat.mattermost.url"),
        miroir,
        lookup: (nom) => secretStore?.lookup(nom),
      });
      return `mattermost\n${cablage.url()}\n${cablage.jeton() ?? ""}`;
    }
    return (
      `discord\n${configBot.getString("chat.discord.guildId")}\n` +
      `${jetonChatDeBot((nom) => secretStore?.lookup(nom), botId, "discord") ?? ""}`
    );
  }

  /**
   * Réconcilie les plateformes d'UN bot avec sa configuration FRAÎCHE.
   *
   * ⚠️ RELECTURE AVANT LECTURE : pour un bot AUTRE que celui de la pile, l'overlay
   * vient d'être écrit par `updatePour` et le cache de SON runtime ne l'a pas vu
   * (« un seul rédacteur par overlay »). Sans `reload()`, on relirait l'ancien
   * interrupteur et l'ancienne URL.
   */
  const rafraichirPlateformes = async (botId: string): Promise<BilanPlateformesAChaud> => {
    const miroir = miroirDuBot(botId);
    if (miroir === undefined) {
      logger.warn("chat.plateformes.bot_inconnu", { bot: botId });
      return { bot: botId, connectes: [], reconnectes: [], deconnectes: [], echecs: [] };
    }
    configsBots.get(botId)?.reload();
    // ⚠️ MÊME règle qu'au démarrage : interrupteur PAR (bot, plateforme) + jeton au
    // coffre. Une plateforme éteinte n'a aucun jeton résolu, donc aucun adaptateur.
    const resolution = resoudreJetonsChatBots({
      bots: [botId],
      lookup: (nom) => secretStore?.lookup(nom),
      active: (id, plateforme) =>
        (configsBots.get(id) ?? config).getString(`chat.${plateforme}.enabled`) === "on",
      logger,
    });
    const jetons = resolution.jetons.get(botId) ?? new Map<PlateformeChat, JetonChat>();
    const bilan = await adaptateursChat.rafraichirBot({
      botId,
      jetons,
      empreinte: (plateforme) => empreinteConnexion(botId, plateforme),
    });
    return { bot: botId, ...bilan };
  };

  /** État LISIBLE des plateformes d'un bot — ce que l'interface peut afficher. */
  const etatPlateformes = (
    botId: string,
  ): Record<PlateformeChat, EtatPlateformeAChaud> | null => {
    if (botId !== botDuRun && configsBots.get(botId) === undefined) return null;
    const configBot = configsBots.get(botId) ?? config;
    const sortie = {} as Record<PlateformeChat, EtatPlateformeAChaud>;
    for (const plateforme of PLATEFORMES_CHAT) {
      const adaptateur = adaptateursChat.pour(botId, plateforme);
      const active = configBot.getString(`chat.${plateforme}.enabled`) === "on";
      const jetonEnregistre = nomsSecretsChat(botId, plateforme).some(
        (nom) => secretStore?.has(nom) === true,
      );
      const statut = adaptateur?.status();
      const synchro = adaptateur?.syncStatus();
      // ⚠️ Nombre de canaux DU BOT DEMANDÉ (son miroir), jamais une valeur globale :
      // zéro canal avec une connexion « on » est un FAIT à montrer, pas un défaut.
      const miroir = miroirDuBot(botId);
      const canauxBot =
        miroir === undefined
          ? 0
          : Object.values(miroir.records()).filter((record) => record.platform === plateforme)
              .length;
      sortie[plateforme] = {
        active,
        jetonEnregistre,
        adaptateur: adaptateur !== undefined,
        etat: statut?.etat ?? "off",
        ...(statut?.raison !== undefined ? { raison: statut.raison } : {}),
        canaux: canauxBot,
        ...(synchro?.backfill.borneAtteinte === true ? { historiqueAnterieur: true } : {}),
        ...(synchro?.dernierContact !== undefined
          ? { dernierContact: synchro.dernierContact }
          : {}),
      };
    }
    return sortie;
  };

  /** Resynchronise la DÉCOUVERTE des canaux (`/users/me/teams` → canaux). */
  const resynchroniserPlateformes = async (
    botId: string,
  ): Promise<{ canaux: number } | null> => {
    let trouve = false;
    for (const plateforme of PLATEFORMES_CHAT) {
      const adaptateur = adaptateursChat.pour(botId, plateforme);
      // Toutes les plateformes ne savent pas ré-énumérer leurs canaux : on ne
      // prétend rien à leur place (Discord n'expose pas encore ce point d'entrée).
      if (adaptateur === undefined) continue;
      if (typeof (adaptateur as { resynchroniser?: unknown }).resynchroniser !== "function") {
        continue;
      }
      trouve = true;
      try {
        await (adaptateur as { resynchroniser(): Promise<void> }).resynchroniser();
      } catch (error) {
        logger.warn("chat.plateformes.resynchronisation_failed", {
          bot: botId,
          plateforme,
          error: messageOf(error),
        });
      }
    }
    if (!trouve) return null;
    const miroir = miroirDuBot(botId);
    const canaux =
      miroir === undefined ? 0 : Object.keys(miroir.records()).length;
    logger.info("chat.plateformes.resynchronisees", { bot: botId, canaux });
    return { canaux };
  };

  const plateformesAChaud: PlateformesAChaudPort = {
    rafraichir: rafraichirPlateformes,
    etat: etatPlateformes,
    resynchroniser: resynchroniserPlateformes,
    /**
     * Un jeton vient d'être écrit ou supprimé : on réconcilie le bot qu'il désigne.
     * ⚠️ Les anciens noms d'instance (`YUKI_CHAT_MATTERMOST`) ne désignent personne :
     * on réconcilie alors le bot de la PILE, seul propriétaire possible de ce nom.
     */
    rafraichirPourSecret: async (nom: string) => {
      const cible = botSecretDeChat(nom);
      const botId = cible?.botId ?? botDuRun;
      if (botId !== botDuRun && configsBots.get(botId) === undefined) {
        logger.warn("chat.plateformes.bot_inconnu", { bot: botId, secret: nom });
        return null;
      }
      return rafraichirPlateformes(botId);
    },
  };

  // Service de DISCUSSION : lit les INTERRUPTEURS (`chat.<plateforme>.enabled`,
  // apply hot) et sert le miroir en LECTURE seule. ⚠️ Plus aucun filtrage par
  // « mode » : le local est TOUJOURS listé, et les canaux des plateformes activées
  // le sont en même temps.
  const chatService = new ChatService({
    mode: () => config.getString("chat.mode"),
    // ⚠️ INTERRUPTEURS des plateformes distantes (`chat.<plateforme>.enabled`) :
    // ils sont INDÉPENDANTS entre eux et n'enlèvent jamais le local.
    enabled: (plateforme) => config.getString(`chat.${plateforme}.enabled`) === "on",
    remoteAgents: () => config.getString("chat.remoteAgents"),
    // ⚠️ SECOND réglage, INDÉPENDANT : image/libraire/archives sans délégation.
    remoteTools: () => config.getString("chat.remoteTools"),
    mirror: chatMirror,
  });

  /**
   * ⚠️ LOT 45 — UN SERVICE DE DISCUSSION PAR BOT, MÉMOÏSÉ.
   *
   * DÉFAUT CORRIGÉ (capture utilisateur : « je suis censé voir les canaux auxquels
   * il a accès, là ça reste vide ») : `chatService` ci-dessus porte le miroir
   * `chatMirror`, c'est-à-dire `<state>/chat-mirror.json` — celui du bot COURANT du
   * gateway. La trame `sessions` le servait à TOUS les clients : une conversation
   * ouverte sur `granolaf` ne voyait donc aucun de SES canaux (ils sont dans
   * `<state>/bots/granolaf/chat-mirror.json`, écrits par SON adaptateur via
   * `creerAdaptateurChat` → `canauxBots.miroirDe(botId)`).
   *
   * ⚠️ Chaque bot a donc SON service : son miroir ET ses interrupteurs
   * (`chat.<plateforme>.enabled` est une clé `bot`). La mémoïsation est
   * indispensable : le transport compare les ports par IDENTITÉ pour n'abonner
   * chaque miroir qu'une fois (`assurerAbonnementChat`).
   * ⚠️ Un bot inconnu rend `undefined` : le transport garde alors `chat` (jamais
   * les canaux d'un bot présentés comme ceux d'un autre).
   */
  const servicesChatParBot = new Map<string, ChatService>();
  const serviceChatPourBot = (botId: string): ChatService | undefined => {
    if (botId === "" || botId === botDuRun) return chatService;
    const deja = servicesChatParBot.get(botId);
    if (deja !== undefined) return deja;
    const configBot = configsBots.get(botId);
    const miroir = canauxBots?.miroirDe(botId);
    if (configBot === undefined || miroir === undefined) return undefined;
    const service = new ChatService({
      mode: () => configBot.getString("chat.mode"),
      enabled: (plateforme) => configBot.getString(`chat.${plateforme}.enabled`) === "on",
      remoteAgents: () => configBot.getString("chat.remoteAgents"),
      remoteTools: () => configBot.getString("chat.remoteTools"),
      mirror: miroir,
    });
    servicesChatParBot.set(botId, service);
    return service;
  };

  /**
   * RÉGLAGES PAR CANAL DU BOT AFFICHÉ (`PATCH /api/chat/conversations/<id>`).
   *
   * ⚠️ MÊME défaut que ci-dessus, autre conséquence : la route écrivait dans
   * `chatMirror` (bot courant) quel que soit le canal. Un canal de `granolaf`
   * réglé depuis l'interface web voyait donc son mode de réponse écrit dans le
   * fichier d'un AUTRE bot — réglage sans effet, et menu qui recoche l'ancienne
   * valeur au rafraîchissement (la liste est autoritaire côté serveur).
   *
   * ⚠️ Les valeurs rendues sont les valeurs EFFECTIVES (même calcul que
   * `adapter.replySettings`) : l'interface coche l'option réellement active.
   */
  const reglagesCanalDeBot = (botId: string) => {
    const service = serviceChatPourBot(botId);
    const miroir = canauxBots?.miroirDe(botId);
    if (service === undefined || miroir === undefined) return undefined;
    return {
      reglages: (conversationId: string): { replyMode?: ChatReplyMode; replyStyle: ChatReplyStyle; quoteAuthor: ChatQuoteAuthor } | null => {
        const record = miroir.record(conversationId);
        if (record === undefined) return null;
        const mode = normalizeReplyMode(record.replyMode);
        return {
          ...(mode !== undefined ? { replyMode: mode } : {}),
          replyStyle: effectiveReplyStyle(record),
          quoteAuthor: effectiveQuoteAuthor(record),
        };
      },
      ecrire: (conversationId: string, patch: ChatReplySettingsPatch): boolean =>
        miroir.setReplySettings(conversationId, patch),
    };
  };

  if (gate.passed) {
    const idleTimeoutMs = config.getNumber("delegation.idleTimeoutMs");
    const totalTimeoutMs = config.getNumber("delegation.totalTimeoutMs");

    const jobStore = JobStore.open({ path: env.jobsStorePath, logger });
    const queue = new JobQueue({
      maxConcurrent: config.getNumber("delegation.maxConcurrent"),
      maxQueue: config.getNumber("delegation.maxQueue"),
    });
    // ⚠️ CAPACITÉS STRUCTURELLES (lot 35h) — pas une permission : un bot sans
    // `execution` NI `delegation` n'INSTANCIE PAS le worker lourd. Aucun
    // `run_command` ne peut donc exister, même par un job importé ou une tâche
    // planifiée : le worker qui les exécuterait n'a jamais été construit.
    // ⚠️ La garde elle-même vit dans `construireWorkerLourdSiAutorise`
    // (`src/bots/profils.ts`) : isolée, elle est TESTABLE avec un ESPION, ce que ce
    // point de composition ne permet pas (il exécute `main()` au chargement).
    /**
     * ⚠️ LOT 36 (L7) — LA FABRIQUE DEVIENT PAR BOT.
     *
     * Ce qui suit ne change pas d'un iota pour le bot de la PILE (`botId` =
     * `botDuRun` ⇒ mêmes capacités, même prompt, même service d'exécution). Ce
     * qui change : un bot SECONDAIRE peut recevoir le SIEN, avec SON prompt
     * (`prompts.heavy` de son overlay), SES capacités (`execution`/`delegation`
     * de son enregistrement) et SON service d'exécution d'agents (L6).
     *
     * ⚠️ Rien n'est construit ici pour les autres bots : `WorkersLourdsBots`
     * n'appelle cette fabrique qu'à la PREMIÈRE demande du bot (L7).
     */
    const creerWorkerLourd = (botId: string): HeavyWorker | undefined =>
      construireWorkerLourdSiAutorise(capacitesDuBot(botId), () => {
        // ⚠️ ALLOWLIST AVANT LE PROMPT : le bloc `<outils>` du prompt est GÉNÉRÉ
        // depuis elle (`src/llm/prompt-systeme.ts`) — un outil ajouté ou retiré
        // apparaît/disparaît sans réédition d'aucun texte.
        // ⚠️ UNE FONCTION, pas une liste : elle est relue à CHAQUE JOB par le
        // worker (`SdkHeavyWorkerConfig.tools`) ET par le prompt ci-dessous, donc
        // une capacité accordée à ce bot profite à sa tâche différée SUIVANTE.
        // Une seule source : `heavyToolOptions(botId)` (aussi utilisée par
        // `outilsDifferesDuBot`, donc par le diagnostic des outils manquants).
        const outilsLourd = (): readonly string[] =>
          toolAllowlist("heavy", heavyToolOptions(botId));
        return createSdkHeavyWorker({
        cwd: env.piCwd,
        agentDir: env.piAgentDir,
        authPath: join(env.piAgentDir, "auth.json"),
        modelsPath,
        // ⚠️ LE PROMPT LOURD EST CELUI DU BOT PROPRIÉTAIRE (audit 2026-11-20) :
        // identité → personnalité → consignes/faits → prompt lourd → outils →
        // RÈGLES EN DERNIER. Assemblage : `src/bots/prompt-lourd.ts` (même ordre
        // que la conversation, même résolution de personnalité, `consignes.md` et
        // `rules.md` DU BOT). Avant, un run planifié de `grolaf` ne contenait ni
        // « Grolaf », ni sa personnalité, ni ses consignes : il exécutait sans
        // savoir qui il était.
        // ⚠️ UNE FONCTION : le prompt est RECOMPOSÉ À CHAQUE JOB (même mécanisme que
        // `modelReference`/`thinking`). Éditer « Prompt système — lourd » prend donc
        // effet au job SUIVANT, sans redémarrage : un worker construit au premier
        // `delegate` ne peut plus geler le texte pour toute la vie du gateway.
        // ⚠️ Les ports sont construits POUR CE BOT (son `consignes.md`, ses règles,
        // sa personnalité) : aucun repli sur les fichiers d'un autre.
        systemPrompt: () => {
          const configBot = configsBots.get(botId) ?? config;
          const outilsBot = outilsBotsParId?.get(botId);
          return composerPromptLourd({
            botId,
            nom: nomDuBot(botId),
            config: configBot,
            fichiersPersonnalite: candidatsPersonnalite(
              { portee: "bot", chemin: outilsBot?.chemins.personalityPath ?? env.personalityPath },
              { portee: "instance", chemin: personalityStore.filePath, store: personalityStore },
            ),
            consignes: portConsignes({
              botId,
              chemin: outilsBot?.chemins.consignesPath ?? env.consignesPath,
              logger,
            }),
            regles: portReglesDuBot({
              botId,
              cheminBot: outilsBot?.chemins.rulesPath ?? env.rulesPath,
              cheminInstance: rulesStore.filePath,
              logger,
            }),
            outils: outilsLourd(),
            logger,
          });
        },
        modelReference: () => liveHeavyReference(botId),
        thinking: () => llmRouting(config, botId).effective.heavy.thinking,
        // ⚠️ VISION DE REPLI (2026-11-16) : le worker lourd ne voit pas les
        // images d'un modèle déclaré texte seul — `lire_fichier`/`recuperer_fichier`
        // les font alors DÉCRIRE, au lieu de refuser (même instance qu'en
        // conversation : une seule description par image).
        visionFallback: visionDescriber,
        // ⚠️ MÉMOIRE DU BOT PROPRIÉTAIRE (audit 2026-11-20) : le worker reçoit le
        // service mémoire DE CE BOT (`servicesMemoire.pour(botId)`), construit sur
        // SON `memory.jsonl` — jamais celui de la pile ni d'un autre. Une FONCTION :
        // le service est résolu à chaque job (un bot arrêté/redémarré en obtient un
        // neuf, adossé à ses stores réouverts).
        memoire: () => servicesMemoire?.pour(botId),
        // ⚠️ RECHERCHE MÉMOIRE (archives) DU BOT PROPRIÉTAIRE : les ports sont
        // construits POUR CE BOT (`outils.archive`, `outils.env.heritageDir`),
        // jamais empruntés à la pile. Une FONCTION : un bot arrêté/redémarré
        // rouvre SES stores.
        heritage: () => {
          const outilsBot = outilsBotsParId?.get(botId);
          const dir =
            outilsBot?.env.heritageDir ??
            (botId === botDuRun ? heritageStore?.dirPath : undefined);
          return dir !== undefined ? new HeritageStore({ dir, logger }) : undefined;
        },
        conversationArchive: () =>
          outilsBotsParId?.get(botId)?.archive ??
          (botId === botDuRun ? conversationArchive : undefined),
        // ⚠️ ALLOWLIST (FONCTION, cf. plus haut) : elle sert À LA FOIS à la
        // politique du worker et au bloc `<outils>` de son prompt — une seule
        // liste, donc aucun texte ne peut annoncer autre chose.
        tools: outilsLourd,
        // ⚠️ OUTILS MCP DU BOT (lot 5) — les DÉFINITIONS d'outils, comme le host :
        //  - `mcp` : le port du BOT (`ServiceMcp`, outils directs de SES serveurs,
        //    FIGÉS au démarrage) → `createMcpTools` ;
        //  - `agentsMcp` : ses serveurs en « agent dédié » (`agent_mcp_<serveur>`),
        //    chacun avec son port RESTREINT à ce serveur (`agentsMcpDuBot`).
        // ⚠️ Une FONCTION : relue à chaque job, un worker construit tôt ne fige
        // pas l'absence de ports. Absent (bot sans serveur) ⇒ aucun outil MCP.
        // ⚠️ C'est l'ALLOWLIST (`tools`) qui décide de ce qui est réellement
        // exposé : sans la capacité `mcp`, ces définitions ne sont jamais vues.
        mcp: () => preparationMcp.services.get(botId),
        agentsMcp: () => agentsMcpDuBot(botId),
        // ⚠️ LIBRAIRE du run DIFFÉRÉ (bug du 2026-11-16) : MÊMES ports de LECTURE
        // que la conversation (recherche, bibliothèque, document, LECTURE d'une
        // page web). Une FONCTION : les ports n'existent qu'après le démarrage
        // (client + archivage créés dans le bloc de la porte GPU) et un worker
        // construit tôt ne doit pas figer leur ABSENCE pour toute sa vie.
        // ⚠️ Sans capture (`capture_libraire` reste au rôle léger) et sans
        // `onShot` (un job n'alimente aucune interface web).
        librarian: () => librarianDifferes,
        ...(executionDuBot(botId) ? { execution: executionDuBot(botId) as AgentExecutionService } : {}),
        ...(executionDuBot(botId) ? { screenshots: executionDuBot(botId) as AgentExecutionService } : {}),
        ...(agentTransfers ? { transfers: agentTransfers } : {}),
        // ⚠️ IMAGES : MÊMES ports que le host local (générateur ComfyUI + copie dans
        // le store des fichiers). La conversation est FORCÉE par le worker à celle
        // de sa conversation propriétaire (le canal), et l'identifiant du fichier
        // produit remonte dans `HeavyRunResult.fichiers` ⇒ il est publié avec le
        // rapport. ⚠️ Pas d'`onImage` : un job n'alimente aucune interface web ;
        // c'est le RAPPORT qui est le canal de sortie.
        images: {
          generate: comfyGenerator.generate,
          archive: generatedImageFiles,
          workflows: {
            candidates: () => comfyWorkflows.candidates(),
            documentationOf: (name: string) => comfyWorkflows.get(name)?.documentation ?? "",
          },
        },
        // ⚠️ FICHIERS : la liste des pièces jointes de la conversation est jointe
        // AUTOMATIQUEMENT au premier message du worker (métadonnées seules).
        files: filesService,
        ...(secretStore ? { secrets: secretStore } : {}),
        // ⚠️ BORNE DES IMAGES SUR LE FIL : une tâche peut lire plusieurs images,
        // et chacune repartirait sinon dans CHAQUE appel modèle de sa boucle
        // d'outils (`500 request entity too large`). Relue à chaque job.
        imageRequestBudgetBytes: () =>
          (configsBots.get(botId) ?? config).getNumber("files.imageRequestBudgetBytes"),
        idleTimeoutMs,
        totalTimeoutMs,
        // ⚠️ CHIEN DE GARDE DÉRIVÉ du plafond de génération RÉEL (relu à chaque job) :
        // une génération peut durer `images.timeoutMs` (1 h par défaut) pendant
        // laquelle la session n'émet AUCUN événement. Un chien de garde fixe à 16 min
        // deviendrait plus COURT que le plafond dès que celui-ci est relevé (vidéo) :
        // il tuerait alors le job AVANT la fin de la génération, sans explication.
        // `resolveToolWatchdogMs` garantit « plafond de génération + marge », sans
        // dépendre de la vigilance de qui règle les valeurs.
        toolWatchdogMs: () =>
          resolveToolWatchdogMs((configsBots.get(botId) ?? config).getNumber("images.timeoutMs")),
        logger,
        });
      });
    /**
     * ⚠️ LOT 36 (L7) — LE WORKER DU PRINCIPAL EST EXACTEMENT CELUI D'AVANT :
     * même garde (`construireWorkerLourdSiAutorise`), même fabrique, mêmes
     * options. Les autres bots n'en ont pas encore : `WorkersLourdsBots.pour()`
     * les construira à leur première demande, sous plafond et selon LEURS
     * capacités (un bot muet n'aura jamais de worker).
     */
    const heavyWorker = creerWorkerLourd(botDuRun);
    workersLourds = new WorkersLourdsBots<HeavyWorker>({
      botDuRun,
      ...(heavyWorker !== undefined
        ? { existants: new Map<string, HeavyWorker>([[botDuRun, heavyWorker]]) }
        : {}),
      capacites: (botId) => capacitesDuBot(botId),
      creer: (botId) => {
        const worker = creerWorkerLourd(botId);
        if (worker === undefined) {
          // Les capacités ont changé entre-temps (registre édité) : on le DIT.
          throw new Error(
            `Le bot « ${botId} » n'a pas le droit à un worker lourd ` +
              "(capacités `execution`/`delegation` absentes).",
          );
        }
        return worker;
      },
      // ⚠️ AUCUN PLAFOND FIGÉ (audit 2026-11-20) : un worker par bot, à la
      // demande, réutilisé ensuite. Le plafond de 3 faisait échouer d'office la
      // tâche du 4ᵉ bot demandeur (`heavy_unavailable` muet, à chaque fois).
      // ⚠️ Si un opérateur impose un plafond (option `plafond`), le dépassement
      // est DIT : journal `bots.worker.plafond` + `refusLisible` transmis au
      // modèle par la délégation.
      // ⚠️ Un bot ARRÊTÉ libère le sien (`ExecutionBots` → `oublier`) : le hook
      // journalise le RSS et le nombre de workers après libération.
      liberer: (botId, worker) => {
        // ⚠️ Les sessions d'un job sont ÉPHÉMÈRES et déjà disposées en fin de
        // run : le worker ne garde aucune session à vie. On appelle néanmoins un
        // éventuel `dispose` (contrat optionnel) pour que toute ressource
        // ajoutée plus tard soit libérée ici, jamais laissée au hasard.
        const detruire = (worker as { dispose?: () => void }).dispose;
        if (typeof detruire === "function") detruire.call(worker);
        logger.info("bots.worker.libere.ressources", { bot: botId });
      },
      logger,
    });
    // ⚠️ MESURE au démarrage : ce que coûte RÉELLEMENT le worker du bot du run.
    workersLourds.journaliserRss();
    // ⚠️ Sans worker lourd, il n'y a RIEN à déléguer : le service de délégation
    // n'est pas construit (sinon `delegate` annoncerait une capacité inexistante).
    if (heavyWorker !== undefined) {
      delegation = createDelegationService({
        store: jobStore,
        queue,
        heavy: heavyWorker,
        // ⚠️ LOT 36 (L11) — LE WORKER EST CELUI DU BOT DU JOB : celui de la pile
        // est `heavyWorker` (identité `===`), un bot secondaire reçoit le sien
        // (`WorkersLourdsBots`, paresseux, plafonné, selon SES capacités). Un
        // bot muet n'a aucun worker ⇒ `delegate` répond `heavy_unavailable`,
        // désormais avec une RAISON lisible (capacité absente ou plafond imposé
        // atteint avec les bots qui l'occupent), jamais un refus muet.
        heavyPour: (botId) =>
          botId === undefined || botId === botDuRun
            ? heavyWorker
            : workersLourds?.pour(botId),
        workerRefus: (botId) =>
          botId === undefined || botId === botDuRun
            ? undefined
            : workersLourds?.refusLisible(botId),
        availability: availabilityPort,
        idleTimeoutMs,
        totalTimeoutMs,
        defaultDeadlineMs: () => config.getNumber("delegation.defaultDeadlineMs"),
        logger,
      });
    }

    // ⚠️ LOT 35i — CHEMIN DE CONSTRUCTION UNIQUE des stores de mémoire :
    // `ouvrirStoresMemoireBot` n'accepte qu'un `Env` RÉSOLU pour UN bot
    // (`pathsForBot`, `src/bots/paths.ts`). Ici, `env` est exactement cet `Env`
    // (rendu par `preparerMultiBot`), et le journal nomme le fichier ouvert :
    // aucune mémoire d'un autre bot ne peut être lue par cette instance.
    const storesMemoire = ouvrirStoresMemoireBot({
      env,
      botId: bots.bot.id,
      logger,
    });
    const memoryStore = storesMemoire.store;
    const memoryIndex = storesMemoire.index;
    // Écriture de fond (extraction + consolidation) sur le compte LOURD quand
    // il est disponible : libère le compte léger (déclaré mono-slot) pour le
    // run de conversation suivant. Repli sur le léger sinon. La référence est
    // RELUE à chaque passe ⇒ un changement de modèle s'applique sans redémarrage.
    const memoryWriteRef = (botId: string): string =>
      memoryWriteModelReference({
        heavyAvailable: resolveAvail(botId).isAvailable("heavy"),
        heavyRef: liveHeavyReference(botId),
        lightRef: liveLightReference(botId),
        logger,
        usage: "extraction memoire",
      });
    /**
     * ⚠️ EXTRACTEUR LLM PARTAGÉ (instance) : il ne dépend que du MODÈLE et du
     * volume `pi`, jamais d'un bot. Le store, lui, est celui du bot.
     */
    const memoryExtractor = (botId: string) => createSdkMemoryExtractor({
      cwd: env.piCwd,
      agentDir: env.piAgentDir,
      authPath: join(env.piAgentDir, "auth.json"),
      modelsPath,
      modelReference: () => memoryWriteRef(botId),
      thinking: () =>
        resolveAvail(botId).isAvailable("heavy") ? liveHeavyThinking(botId) : liveLightThinking(botId),
      timeoutMs: () => config.getNumber("memory.extract.timeoutMs"),
      logger,
    });
    /**
     * ⚠️ LOT 36 (L11) — RÉGLAGES DE MÉMOIRE D'UN BOT : toutes les clés
     * `memory.*` sont de portée `bot` (`src/config/schema.ts`) : un bot peut donc
     * avoir une mémoire plus large, plus petite, ou coupée. Lues à CHAQUE appel
     * (`apply: hot`), depuis la configuration DE CE BOT.
     */
    const reglagesMemoire = (cfg: ConfigRuntime) => ({
      enabled: () => cfg.getString("memory.enabled") === "on",
      bounds: () => ({
        topK: cfg.getNumber("memory.recall.topK"),
        budgetChars: cfg.getNumber("memory.recall.budgetChars"),
        timeoutMs: cfg.getNumber("memory.recall.timeoutMs"),
      }),
      maxItemsPerPass: () => cfg.getNumber("memory.extract.maxItems"),
      // Passe de SOLIDIFICATION à la mise de côté d'une conversation : relecture
      // ENTIÈRE mais BORNÉE (taille d'un appel + nombre d'appels).
      setAsideBounds: () => ({
        maxChars: cfg.getNumber("memory.setAside.maxChars"),
        maxChunks: cfg.getNumber("memory.setAside.maxChunks"),
      }),
    });
    memoryService = new MemoryService({
      store: memoryStore,
      index: memoryIndex,
      logger,
      ...reglagesMemoire(config),
      extractor: memoryExtractor(botDuRun),
    });
    memoryService.start();
    logger.info("memory.ready", {
      enabled: config.getString("memory.enabled") === "on",
      entries: memoryStore.size,
      store: storesMemoire.fichier,
      index: storesMemoire.fichierIndex,
      bot: storesMemoire.botId,
      write_role: heavyAvailableAtStart ? "heavy" : "light",
    });

    // CONSOLIDATION HEBDOMADAIRE (lot 29) — ⚠️ MODÈLE LOURD IMPOSÉ, SANS REPLI.
    // L'extracteur vise `liveHeavyReference()` : si le lourd est indisponible, la
    // passe est REFUSÉE (et le dit dans son rapport), elle n'est jamais confiée au
    // léger. Session éphémère SANS OUTIL (`tools: []`) : anti-récursion.
    const consolidationArchive = new ConsolidationArchiveStore({
      dir: storesMemoire.env.memoryConsolidationDir,
      logger,
    });
    consolidationHebdo = new ConsolidationHebdo({
      store: memoryStore,
      index: memoryIndex,
      logger,
      archive: consolidationArchive,
      statePath: storesMemoire.env.memoryConsolidationStatePath,
      settings: () => ({
        enabled: config.getString("memory.consolidation.enabled") === "on",
        cron: config.getString("memory.consolidation.cron"),
        // ⚠️ Fuseau LU, jamais supposé : « 3 h de Paris » = `Europe/Paris`.
        fuseau: config.getString("memory.consolidation.timeZone"),
        budgetTokens: config.getNumber("memory.consolidation.budgetTokens"),
        retention: config.getNumber("memory.consolidation.retention"),
      }),
      extractor: () =>
        createSdkConsolidationHebdoExtractor({
          cwd: env.piCwd,
          agentDir: env.piAgentDir,
          authPath: join(env.piAgentDir, "auth.json"),
          modelsPath,
          modelReference: liveHeavyReference,
          // ⚠️ Consolidation HEBDOMADAIRE : le LOURD est IMPOSÉ (aucun repli),
          // mais sa réflexion suit `llm.heavy.thinking` — jamais un `off` figé
          // (le défaut du rôle est `high`, voir `src/config/schema.ts`).
          thinking: liveHeavyThinking,
          // Une passe peut traiter un lot volumineux : délai GÉNÉREUX, jamais 30 s.
          timeoutMs: () => Math.max(180_000, config.getNumber("memory.extract.timeoutMs")),
          logger,
        }),
      // ⚠️ Contexte du modèle LOURD **réellement configuré**, LU dans `models.json`
      // (amendement ①) ; repli explicite sur la fiche en mémoire si le fichier est
      // illisible — jamais un 1 M codé en dur.
      contexteModele: () =>
        contexteModeleDepuisFichier(modelsPath, liveHeavyReference()) ??
        llmRouting(config).models.heavy.contextWindow,
    });
    logger.info("memory.consolidation.ready", {
      cron: config.getString("memory.consolidation.cron"),
      fuseau: config.getString("memory.consolidation.timeZone"),
      budget_tokens: config.getNumber("memory.consolidation.budgetTokens"),
      retention: config.getNumber("memory.consolidation.retention"),
      contexte_modele:
        contexteModeleDepuisFichier(modelsPath, liveHeavyReference()) ??
        llmRouting(config).models.heavy.contextWindow,
      archive_dir: consolidationArchive.dirPath,
      modele: liveHeavyReference(),
    });

    // ── LOT 35i : CONSOLIDATION DE TOUS LES BOTS, ORDONNANCÉE ──────────────
    // ⚠️ Chaque bot a SON `memory.jsonl` (lot 35a). Les passes sont exécutées
    // UNE PAR UNE, dans l'ordre du registre, en commençant APRÈS le dernier bot
    // consolidé (curseur persisté) : jamais deux fois de suite le même bot, et
    // une séquence interrompue reprend au tick suivant.
    // ⚠️ Les réglages de PLANIFICATION sont d'INSTANCE (un seul calendrier) ;
    // `memory.consolidation.enabled` AUSSI depuis le classement validé
    // (`docs/classement-des-reglages.md`) : c'est un interrupteur d'INSTALLATION,
    // il n'a plus de côté « par bot ».
    // ⚠️ Ce qui reste PAR BOT n'est pas un réglage : un bot sans capacité `memoire`
    // (ou sans volume) est SAUTÉ par l'ordonnanceur — on ne régresse pas là-dessus.
    // ⚠️ Aucun store n'est ouvert tant qu'aucune passe n'est demandée : un bot
    // qui ne consolide pas ne coûte rien.
    fabriqueMemoireBots = new FabriqueMemoireBots({
      envInstance: bots.envInstance,
      mode: bots.mode,
      logger,
    });
    // ⚠️ LOT 36 (L3-b) : la fabrique ADOPTE les stores du bot de la pile, ouverts
    // juste au-dessus (`ouvrirStoresMemoireBot`). Sans cette adoption, une passe
    // de consolidation appellerait `storesDe(pile)` et ouvrirait un SECOND
    // `MemoryStore` sur le même `memory.jsonl` — deux écrivains.
    fabriqueMemoireBots.adopter(storesMemoire);
    /**
     * ⚠️ LOT 36 (L11) — UN SERVICE DE MÉMOIRE PAR BOT.
     *
     * Le service du bot de la PILE est celui de `main()` (identité `===`, donc
     * `/api/memory` et la consolidation gardent leur objet). Un bot secondaire
     * reçoit le SIEN, adossé à SES stores (`FabriqueMemoireBots`) : sa mémoire
     * n'est ni celle de `yuki`, ni vide.
     *
     * ⚠️ Paresseux : un bot dont le host n'est pas construit ne coûte rien ; son
     * `memory.jsonl` n'est ouvert qu'à sa première demande.
     */
    servicesMemoire = new ServicesMemoireBots<MemoryService>({
      pile: botDuRun,
      duRun: memoryService,
      storesDe: (botId) => fabriqueMemoireBots?.storesDe(botId) as NonNullable<
        ReturnType<FabriqueMemoireBots["storesDe"]>
      >,
      creer: (botId, stores) =>
        new MemoryService({
          store: stores.store,
          index: stores.index,
          logger,
          // ⚠️ Les réglages sont ceux du BOT (clés `memory.*` = portée `bot`).
          ...reglagesMemoire(configsBots.get(botId) ?? config),
          extractor: memoryExtractor(botId),
        }),
      logger,
    });
    const passeDuBot = (botId: string): ConsolidationHebdo | undefined => {
      // ⚠️ `memory.consolidation.enabled` est une clé d'INSTANCE : on lit la valeur
      // COMMUNE (`config.getString`), jamais l'overlay du bot — une clé `instance`
      // y serait ignorée de toute façon (`runtime.ts`).
      // ⚠️ Un bot sans mémoire est déjà sauté (capacités vides ⇒ aucun bot retenu par
      // l'ordonnanceur ; stores absents ⇒ `undefined` ci-dessous) : ce n'est pas
      // l'interrupteur qui doit le faire.
      if (config.getString("memory.consolidation.enabled") !== "on") return undefined;
      const stores = fabriqueMemoireBots?.storesDe(botId);
      if (!stores) return undefined;
      const archive = new ConsolidationArchiveStore({
        dir: stores.env.memoryConsolidationDir,
        logger,
      });
      return new ConsolidationHebdo({
        // ⚠️ Le journal, l'extracteur et le contexte sont PARTAGÉS ; les stores,
        // l'archive et le fichier d'état sont CEUX DU BOT.
        store: stores.store,
        index: stores.index,
        logger,
        archive,
        statePath: stores.env.memoryConsolidationStatePath,
        settings: () => ({
          enabled: true,
          cron: config.getString("memory.consolidation.cron"),
          fuseau: config.getString("memory.consolidation.timeZone"),
          budgetTokens: config.getNumber("memory.consolidation.budgetTokens"),
          retention: config.getNumber("memory.consolidation.retention"),
        }),
        extractor: () =>
          createSdkConsolidationHebdoExtractor({
            cwd: env.piCwd,
            agentDir: env.piAgentDir,
            authPath: join(env.piAgentDir, "auth.json"),
            modelsPath,
            modelReference: () => liveHeavyReference(botId),
            thinking: () => liveHeavyThinking(botId),
            timeoutMs: () => Math.max(180_000, config.getNumber("memory.extract.timeoutMs")),
            logger,
          }),
        contexteModele: () =>
          contexteModeleDepuisFichier(modelsPath, liveHeavyReference(botId)) ??
          llmRouting(config, botId).models.heavy.contextWindow,
      });
    };
    consolidationBots = new ConsolidationBots({
      bots: () => {
        const liste = bots.registre?.bots;
        if (!liste || liste.length === 0) {
          // Mode mono-bot historique : le bot unique a toutes les capacités.
          return [
            { id: bots.bot.id, capacites: [...CAPACITES_BOT] as readonly string[] },
          ];
        }
        return liste
          .slice()
          .sort((a, b) => a.ordre - b.ordre)
          .map((bot) => ({ id: bot.id, capacites: bot.capacites as readonly string[] }));
      },
      passeDe: (botId) => {
        // ⚠️ Le bot ACTIF réutilise l'instance déjà construite (celle qu'affiche
        // `/api/memory`) : deux instances écriraient le même `memory.jsonl`.
        if (botId === storesMemoire.botId && consolidationHebdo) return consolidationHebdo;
        return passeDuBot(botId);
      },
      statePath: join(env.mountPoints.state, FICHIER_ETAT_CONSOLIDATION_BOTS),
      settings: () => ({
        enabled: config.getString("memory.consolidation.enabled") === "on",
        cron: config.getString("memory.consolidation.cron"),
        fuseau: config.getString("memory.consolidation.timeZone"),
      }),
      logger,
    });
    logger.info("memory.consolidation.multi.ready", {
      etat: join(env.mountPoints.state, FICHIER_ETAT_CONSOLIDATION_BOTS),
      bots: bots.registre?.bots.length ?? 1,
    });

    // ── MÉMOIRE PAR BOT côté API (`/api/bots/<id>/memory…`) ────────────────
    // ⚠️ Le bot de la PILE rend les objets de `main()` (identité `===`) : la
    // route `/api/bots/<pile>/memory` se comporte EXACTEMENT comme `/api/memory`.
    // Un autre bot rend SES stores et SES versions de consolidation ; un
    // identifiant inconnu rend `undefined` (404 nommé) — jamais la pile.
    const consolidationsParBot = new Map<string, ConsolidationHebdo>();
    portMemoireBot = (botId: string): MemoryBotAdmin | undefined => {
      if (botId === botDuRun) {
        if (!memoryService) return undefined;
        return {
          admin: memoryService,
          ...(consolidationHebdo ? { consolidation: consolidationHebdo } : {}),
          nom: nomDuBot(botId),
        };
      }
      // ⚠️ Existence du bot : même autorité que les consignes durables
      // (`outilsBotsParId`, résolu au démarrage depuis le registre).
      if (outilsBotsParId?.get(botId) === undefined) return undefined;
      const admin = servicesMemoire?.pour(botId);
      if (!admin) return undefined;
      let consolidation = consolidationsParBot.get(botId);
      if (consolidation === undefined) {
        const construit = passeDuBot(botId);
        if (construit) {
          consolidationsParBot.set(botId, construit);
          consolidation = construit;
        }
      }
      return {
        admin,
        ...(consolidation ? { consolidation } : {}),
        nom: nomDuBot(botId),
      };
    };

    // Lot 13 : archive « vie antérieure » — dossier SÉPARÉ du store de mémoire,
    // jamais fusionné. On met en place la structure (notice + manifeste) si elle
    // manque, puis on la rend consultable à la demande (outil + signal).
    heritageStore = new HeritageStore({ dir: storesMemoire.env.heritageDir, logger });
    heritageStore.ensureLayout();
    logger.info("memory.heritage.ready", {
      dir: heritageStore.dirPath,
      entries: heritageStore.info().entries,
    });

    // Archive des conversations MISES DE CÔTÉ : dossier dédié du volume `state`
    // (une conversation = un fichier JSON complet) + index plein texte FTS5
    // DÉRIVÉ. ⚠️ JAMAIS injectée dans le prompt : consultable uniquement sur
    // demande explicite via l'outil `chercher_conversations_archivees`.
    conversationArchive = new ConversationArchiveStore({
      dir: storesMemoire.env.conversationArchiveDir,
      indexPath: storesMemoire.env.conversationArchiveIndexPath,
      logger,
    });
    conversationArchive.ensureLayout();
    logger.info("memory.conversation_archive.ready", {
      dir: conversationArchive.dirPath,
      index: conversationArchive.indexFilePath,
      conversations: conversationArchive.info().conversations,
    });

    // --- LOT 36 (L3-b) : LES OUTILS PAR BOT ----------------------------------
    // Une Map `<botId, OutilsBot>` À CÔTÉ des objets déjà construits (mémoire,
    // archive, avatar, personnalité, règles, épingles, réactions), MÊME PRINCIPE
    // que L3-a : aucun appelant changé. Le bot de la PILE RÉUTILISE exactement
    // les objets d'aujourd'hui (`existantsPile`) — une seule instance de chaque
    // store, donc un seul écrivain par fichier.
    // ⚠️ `envPourBot` n'est résolu qu'UNE fois par bot, à partir de l'`Env`
    // d'INSTANCE (`bots.envInstance`) : il n'est pas idempotent.
    // ⚠️ LOT 36 (L3-c) : la Map est désormais LUE PAR LA FABRIQUE DE PILES
    // (`outilsPour`), qui la consulte à chaque ouverture — c'est le point
    // d'accroche préparé pour L3-d (le `PiHost` d'un bot).
    const outilsBots = creerOutilsBots({
      envInstance: bots.envInstance,
      mode: bots.mode,
      bots: bots.aDemarrer.map((entree) => entree.id),
      pile: botDuRun,
      configs: configsBots,
      fabrique: fabriqueMemoireBots,
      // ⚠️ LOT 36 (L3-c) : LE MÊME résolveur que les piles de sources — l'`Env` d'un
      // bot n'est résolu qu'UNE fois, et les deux fabriques reçoivent le MÊME objet.
      resoudreEnvBot: (botId) => envsBots.pour(botId),
      existantsPile: {
        memoire: storesMemoire,
        archive: conversationArchive,
        avatar: avatarStore,
        personnalite: personalityStore,
        regles: rulesStore,
        reactions: reactionStore,
      },
      logger,
    });
    // ⚠️ La fabrique de piles lit cette Map par relais : elle est construite AVANT
    // (la pile du bot actif existe déjà) et ses lectures sont PARESSEUSES.
    outilsBotsParId = outilsBots;
    const outilsPile = outilsBots.get(botDuRun);
    if (!outilsPile) {
      // Impossible : `creerOutilsBots` garantit la présence du bot de la pile.
      throw new Error(
        `Outils introuvables pour le bot « ${botDuRun} » : démarrage impossible.`,
      );
    }
    // ⚠️ Ce que le démarrage doit DIRE : pour quels bots un jeu d'outils existe,
    // et sur QUELS CHEMINS (jamais un contenu : une personnalité, une règle ou un
    // souvenir ne vont pas au journal).
    logger.info("bots.outils", {
      bots: [...outilsBots.keys()].join(","),
      pile: botDuRun,
    });
    for (const [botId, outils] of outilsBots) {
      if (botId === botDuRun) continue;
      logger.info("bots.outils.bot", {
        bot: botId,
        memoire: outils.chemins.memoryStorePath,
        archive: outils.chemins.conversationsArchiveDir,
        avatar: outils.chemins.avatarDir,
        personnalite: outils.chemins.personalityPath,
        regles: outils.chemins.rulesPath,
        epingles: outils.chemins.sessionPinsPath,
        reactions: outils.chemins.reactionsPath,
      });
    }

    /**
     * ⚠️ RÈGLES DU BOT DE LA PILE — MÊME résolution que la personnalité :
     * fichier DU BOT (`<state>/bots/<id>/rules.md`) → fichier HISTORIQUE de
     * l'instance (`<state>/rules.md`) → rien.
     *
     * Bug corrigé : le host de la pile recevait `rulesStore`, ouvert sur le
     * fichier d'INSTANCE — or la migration multi-bot a DÉPLACÉ ce fichier sous
     * le dossier du bot. Les règles du bot de la pile n'étaient donc jamais
     * injectées (seuls les bots secondaires lisaient leur fichier). Aucun
     * `botId` n'est traité à part : les deux emplacements sont candidats.
     */
    const portReglesPile = portReglesDuBot({
      botId: botDuRun,
      cheminBot: outilsPile.chemins.rulesPath,
      cheminInstance: rulesStore.filePath,
      logger,
    });
    /**
     * ⚠️ ÉDITION des règles (`GET/PUT /api/self/rules`) : le MÊME ordre de
     * candidats que l'injection, pour que l'interface écrive LE FICHIER LU.
     * Sinon un enregistrement réussit dans un fichier que plus personne ne lit
     * (panne silencieuse).
     */
    const reglesAdmin = new ReglesAdminEffectives({
      instancePath: rulesStore.filePath,
      cheminBot: outilsPile.chemins.rulesPath,
      logger,
    });
    reglesAdminEffectives = reglesAdmin;
    const reglesPile = portReglesPile.read();
    logger.info("rules.source", {
      bot: botDuRun,
      portee: portReglesPile.provenance(),
      fichier: portReglesPile.chemin() ?? "",
      chars: reglesPile.chars,
    });
    /**
     * ⚠️ CONSIGNES DURABLES DU BOT DE LA PILE — `<state>/bots/<id>/consignes.md`.
     * Une seule résolution (le fichier du bot), relue à CHAQUE tour par
     * l'extension et écrite par les quatre outils. Ce n'est PAS la mémoire :
     * consignes et faits sont TOUJOURS injectés.
     */
    const portConsignesPile = portConsignes({
      botId: botDuRun,
      chemin: outilsPile.chemins.consignesPath,
      logger,
    });
    const consignesPile = portConsignesPile.lire();
    logger.info("consignes.source", {
      bot: botDuRun,
      fichier: portConsignesPile.chemin(),
      consignes: consignesPile.consignes.length,
      faits: consignesPile.faits.length,
    });

    // --- Libraire de Pi-Web : client HTTP + archivage EN TÂCHE DE FOND --------
    // ⚠️ Le libraire est un service EXTERNE. Le client relit la configuration à
    // CHAQUE appel (`apply: hot`) ; l'archivage est soumis à un service de fond
    // DÉDIÉ qui réutilise le `JobStore`/`JobQueue` et le canal de report des jobs.
    // ⚠️ Les quatre outils ne sont exposés au modèle que si l'URL de base est
    // renseignée AU DÉMARRAGE (l'allowlist est fixée à la création du host) ;
    // c'est la seule action qui requiert un redémarrage.
    const librarianClient = createLibrarianClient({
      config: () => ({
        baseUrl: config.getString("librarian.baseUrl"),
        agentToken: config.getString("librarian.agentToken"),
        apiKey: config.getString("librarian.apiKey"),
      }),
      logger,
    });
    const librarianJobs = JobStore.open({ path: env.librarianJobsPath, logger });
    const librarianArchive = createLibrarianArchiveService({
      store: librarianJobs,
      client: librarianClient,
      synthesizer: createSdkLibrarianSynthesizer({
        cwd: env.piCwd,
        agentDir: env.piAgentDir,
        authPath: join(env.piAgentDir, "auth.json"),
        modelsPath,
        modelReference: () =>
          memoryWriteModelReference({
            heavyAvailable: resolveAvail().isAvailable("heavy"),
            heavyRef: liveHeavyReference(),
            lightRef: liveLightReference(),
            logger,
            usage: "synthese libraire",
          }),
        thinking: () =>
          resolveAvail().isAvailable("heavy")
            ? liveHeavyThinking()
            : liveLightThinking(),
        timeoutMs: () => config.getNumber("librarian.archiveTimeoutMs"),
        systemPrompt: LIBRARIAN_SYNTHESIZER_SYSTEM_PROMPT,
        logger,
      }),
      logger,
    });
    const librarianConfigured = config.getString("librarian.baseUrl").trim() !== "";
    // Captures de pages web (Libry) : stockage local + diffusion vers l'UI.
    // ⚠️ Ces captures ne sont plus ÉPHÉMÈRES : elles sont CONSERVÉES comme les
    // pièces jointes (même réglage `files.retentionDays`, même purge) et donc
    // RESTAURABLES après rechargement.
    librarianShots = new LibrarianShotsStore({
      dir: env.librarianShotsDir,
      logger,
      retentionDays: () => config.getNumber("files.retentionDays"),
    });
    librarianShots.ensureLayout();
    const purgedShotsAtStart = librarianShots.purgeExpired();
    const librarianConfiguredAtStart = librarianConfigured;
    const librarianCaptureEnabledAtStart =
      librarianConfiguredAtStart && config.getString("librarian.screenshot") === "on";
    logger.info("librarian.ready", {
      configured: librarianConfigured,
      capture: librarianCaptureEnabledAtStart,
      jobs: env.librarianJobsPath,
      shots: env.librarianShotsDir,
      purgedShots: purgedShotsAtStart,
      retentionDays: config.getNumber("files.retentionDays"),
    });

    // Diffusion des captures de pages web vers l'UI (trame de contrôle `screenshot`).
    const librarianShotListeners = new Set<(event: ScreenshotViewEvent) => void>();
    /**
     * Vue d'une capture, telle que l'interface l'affiche. UN SEUL constructeur :
     * la diffusion en direct et la RESTAURATION après rechargement produisent donc
     * exactement la même trame (aucune divergence possible entre les deux).
     */
    function librarianShotFrame(view: LibrarianShotView, sessionId: string): CapturedScreenshotView {
      return {
        agentId: view.host,
        agentName: view.host,
        sessionId,
        dataUrl: view.imageSrc,
        format: view.mimeType.split("/")[1] ?? "png",
        width: view.width ?? 0,
        height: view.height ?? 0,
        bytes: view.bytes,
        capturedAt: view.capturedAt,
        source: "web",
        url: view.pageUrl,
      };
    }
    const librarianShotBus: ScreenshotGatewayPort = {
      subscribeScreenshots: (listener) => {
        librarianShotListeners.add(listener);
        return () => {
          librarianShotListeners.delete(listener);
        };
      },
      // RESTAURATION après rechargement / bascule : les captures de cette
      // conversation encore valables (rétention non atteinte). Le transport les
      // renvoie en trames de CONTRÔLE juste après le snapshot.
      capturesForSession: (sessionId) => {
        const store = librarianShots;
        if (!store) return [];
        return store.list({ sessionId }).map((record) => ({
          kind: "captured" as const,
          screenshot: librarianShotFrame(store.toView(record), sessionId),
        }));
      },
    };
    const emitLibrarianShot = (view: LibrarianShotView): void => {
      if (!view.sessionId) return;
      const event: ScreenshotViewEvent = { kind: "captured", screenshot: librarianShotFrame(view, view.sessionId) };
      for (const listener of [...librarianShotListeners]) {
        try {
          listener(event);
        } catch {
          // Un client en échec ne doit pas interrompre les autres.
        }
      }
    };

    // ⚠️ LIBRAIRE D'UN RUN DISTANT : MÊMES ports que le host local (client,
    // archivage de fond, captures, stockage), avec les MÊMES bornes. La seule
    // différence est la conversation FORCÉE au canal (faite par
    // `buildRemoteRunTools`) : une capture doit être enregistrée dans le fil du
    // canal, pas sous l'identifiant éphémère du run.
    remoteLibrarian = librarianConfigured
      ? {
          client: librarianClient,
          archive: librarianArchive,
          // ⚠️ LECTURE du TEXTE d'une page (`POST /read`) : le MÊME client, donc la
          // MÊME configuration relue à chaud et les MÊMES erreurs typées.
          read: librarianClient,
          screenshot: librarianClient,
          shots: librarianShots,
          // ⚠️ COPIE de la capture dans le store des FICHIERS de la conversation (même
          // archiveur que `generer_image`) : c'est elle qui donne à la capture un
          // identifiant PUBLIABLE, donc l'image dans le canal. `buildRemoteRunTools`
          // l'enveloppe pour que l'identifiant remonte au message publié.
          files: generatedImageFiles,
          onShot: (view: LibrarianShotView) => emitLibrarianShot(view),
          captureEnabled: () => config.getString("librarian.screenshot") === "on",
          // ⚠️ Capacité VISION relue à chaque capture (le modèle peut changer à chaud).
          receivesImages: () => effectiveLlmConfig(config).light.vision,
        }
      : undefined;

    // ⚠️ LIBRAIRE D'UN RUN DIFFÉRÉ (job lourd) : le MÊME client et le MÊME
    // archivage que la conversation, donc les MÊMES bornes, la MÊME configuration
    // relue à chaud et les MÊMES erreurs typées. On n'y met PAS `screenshot` /
    // `shots` : `capture_libraire` reste au rôle léger (garde conservée), et un
    // job n'a pas d'interface à alimenter.
    // ⚠️ Sans URL de base, aucune de ces trois fonctions n'est utilisable : on
    // n'annonce donc pas les outils (politique : `librarianDifferes !== undefined`).
    librarianDifferes = librarianConfigured
      ? { client: librarianClient, archive: librarianArchive, read: librarianClient }
      : undefined;

    // Diffusion des IMAGES GÉNÉRÉES vers l'UI (trame de contrôle `image`). Les
    // abonnés sont posés par le transport WS ; un client en échec ne doit jamais
    // interrompre les autres. ⚠️ Seules des métadonnées et un chemin SAME-ORIGIN
    // voyagent : aucun octet d'image, aucun nom de fichier du serveur ComfyUI.
    const imageViewListeners = new Set<(view: ComfyImageView) => void>();
    const imageFinalPromptListeners = new Set<(view: ComfyImageFinalPromptView) => void>();
    imagesGateway = {
      subscribeImages: (listener) => {
        imageViewListeners.add(listener);
        return () => {
          imageViewListeners.delete(listener);
        };
      },
      subscribeImageFinalPrompts: (listener) => {
        imageFinalPromptListeners.add(listener);
        return () => {
          imageFinalPromptListeners.delete(listener);
        };
      },
      // RESTAURATION après rechargement / bascule : les images de cette
      // conversation encore valables (rétention non atteinte). Le transport les
      // renvoie en trames de CONTRÔLE juste après le snapshot — c'est ce qui fait
      // qu'une image générée ne disparaît plus au rechargement.
      imagesForSession: (sessionId) =>
        comfyImages.list({ sessionId }).map((record) => comfyImages.toView(record)),
    };
    const emitGeneratedImage = (view: ComfyImageView): void => {
      if (!view.sessionId) return;
      // ⚠️ Rattachement AVANT diffusion : c'est lui qui permet de retrouver
      // l'image au rechargement (la vue seule ne survit pas au fil).
      try {
        comfyImages.attach(view.id, view.sessionId);
      } catch (error) {
        logger.warn("comfy.image.attach.failed", { error: messageOf(error) });
      }
      for (const listener of [...imageViewListeners]) {
        try {
          listener(view);
        } catch {
          // Un client en échec ne doit pas interrompre les autres.
        }
      }
    };

    // ⚠️ PROMPT ENREGISTRÉ vs PROMPT LIVRÉ (`src/config/runtime.ts`) : `prompts.light` est
    // éditable dans Configuration et sa valeur ENREGISTRÉE l'emporte sur
    // `config/pi/system-prompt.md`. Un prompt sauvegardé AVANT le lot 28 ne parle donc pas
    // de `programmer_envoi` : le modèle suit la consigne la plus ancienne et affirme une
    // incapacité qui est fausse (« je n'ai pas de minuteur », production 2026-11-04),
    // pendant qu'un run de canal publie à l'heure dite. On le DIT au démarrage — jamais de
    // réécriture silencieuse du texte de l'utilisateur.
    const promptLeger = config.getString("prompts.light");
    // ⚠️ Un avertissement doit dire QUOI FAIRE (sinon c'est du bruit) : l'origine et
    // l'action sont dans les champs. Deux cas signalés : prompt VIDE (aucune
    // consigne) et prompt enregistré qui CONTREDIT une capacité (`programmer_envoi`).
    avertirSiPromptLegerIncomplet(logger, promptLeger, config.originOf("prompts.light"));
    // ⚠️ PERSONNALITÉ : UNE SEULE SOURCE (`prompts.personnalite`), résolue par
    // `resoudrePersonnaliteBot` — champ renseigné → fichier DU BOT → fichier
    // HISTORIQUE d'instance (`<state>/personality.md`) → défaut livré. C'est ce
    // TEXTE-LÀ qui est composé, et il l'est UNE fois : aucune personnalité n'est
    // plus concaténée à la fin du prompt (la seconde source qui gagnait est
    // supprimée).
    // ⚠️ RÉGRESSION 2026-11-14 : pour le bot de la PILE, `personalityStore` est le
    // store d'INSTANCE ; son fichier de bot (`<state>/bots/<id>/personality.md`)
    // n'était donc JAMAIS lu, et le fichier historique n'était lu que par ce
    // store. Les DEUX chemins sont désormais candidats, dans cet ordre.
    const personnalite = resoudrePersonnaliteBot({
      botId: botDuRun,
      config,
      fichiers: candidatsPersonnalite(
        {
          portee: "bot",
          chemin: outilsPile.chemins.personalityPath,
          // ⚠️ PAS de `store` ici : pour le bot de la PILE, `outilsPile.personnalite`
          // EST le store d'instance (`<state>/personality.md`), donc son contenu
          // n'est pas celui du fichier du bot. Le module lit le CHEMIN demandé.
          // En mono-bot, les deux chemins sont identiques : `candidatsPersonnalite`
          // dédoublonne et garde la portée la plus spécifique.
        },
        { portee: "instance", chemin: personalityStore.filePath, store: personalityStore },
      ),
      logger,
    }).texte;
    const promptLourd = config.getString("prompts.heavy");
    avertirSiPromptsASurveiller(
      logger,
      { personnalite, light: promptLeger, heavy: promptLourd },
      {
        personnalite: config.originOf("prompts.personnalite"),
        light: config.originOf("prompts.light"),
        heavy: config.originOf("prompts.heavy"),
      },
    );
    const outilsLegerPile = outilsLegerDuBot(botDuRun);
    /**
     * PROMPT SYSTÈME EFFECTIF du bot de la pile — point d'assemblage UNIQUE :
     * identité (`nomDuBot`) + personnalité RÉSOLUE (`prompts.personnalite`) +
     * prompt léger (`prompts.light`) + liste d'outils GÉNÉRÉE (`outilsLegerPile`),
     * puis la consigne de voix. Éditer la personnalité ne touche donc jamais la
     * liste d'outils, et un outil ajouté/retiré apparaît/disparaît sans réédition.
     */
    const promptSystemePile = appendVoiceInstruction(
      composerPromptSysteme({
        nom: nomDuBot(botDuRun),
        personnalite,
        prompt: promptLeger,
        outils: outilsLegerPile,
      }),
      isTtsEnabled(config),
    );
    /**
     * ⚠️ PROMPT DU TOUR du bot de la pile — LA correction du bug du 2026-11-14.
     *
     * Même assemblage que `promptSystemePile`, mais RELU À CHAQUE TOUR par une
     * extension : `prompts.personnalite`, `prompts.light`, le fichier de
     * personnalité et les règles sont donc effectifs au MESSAGE SUIVANT, sans
     * redémarrage. Avant, le `systemPrompt` était figé au démarrage : `grolaf`
     * avait sa personnalité saisie et répondait « je suis là — Yuki ».
     *
     * ⚠️ FIGÉS VOLONTAIREMENT : le NOM (registre), la liste d'outils (politique du
     * host) et la consigne de voix (`tts.enabled`, réglage `apply: restart`).
     */
    const portPromptDuTourPile = creerPortPromptDuTour({
      botId: botDuRun,
      nom: nomDuBot(botDuRun),
      config,
      fichiersPersonnalite: candidatsPersonnalite(
        { portee: "bot", chemin: outilsPile.chemins.personalityPath },
        { portee: "instance", chemin: personalityStore.filePath, store: personalityStore },
      ),
      outils: outilsLegerPile,
      voix: isTtsEnabled(config),
      valeurInitiale: promptSystemePile,
      autresBots: autresBotsDuBot(botDuRun),
      logger,
    });
    // ⚠️ LOT 36 (L3-d) — LES `PiHost` PAR BOT.
    // Les options du host du BOT DU RUN sont désormais un OBJET NOMMÉ, construit
    // ICI à l'IDENTIQUE : il est passé tel quel à `createPiHost` (identité des
    // options et des ports), et les hosts des autres bots en DÉRIVENT
    // (`src/bots/hosts.ts`). Aucune option de ce bloc n'a changé.
    /**
     * ⚠️ SERVEURS MCP EN « AGENT DÉDIÉ » D'UN BOT (case `mcp.serveurs[].agentDedie`).
     *
     * Un port par serveur concerné, exposé au modèle sous UN SEUL nom
     * (`agent_mcp_<serveur>`) : son exécution passe par le WORKER LOURD existant
     * (`createSdkHeavyWorker`, session éphémère, chien de garde par outil) qui ne
     * porte QUE les N outils de CE serveur (`agent.port`, restreint au serveur).
     *
     * ⚠️ RIEN N'EST CONSTRUIT POUR UN SERVEUR DONT LA CASE EST DÉCOCHÉE : la
     * découverte ne rend un `agentsDedies` que pour les serveurs cochés ET
     * joignables (serveur injoignable ⇒ aucun outil unique, démarrage OK).
     * ⚠️ C'est la CAPACITÉ `mcp` qui reste le seul interrupteur : l'allowlist du
     * bot ne contient `agent_mcp_…` que si elle est ouverte (`filtrerSelonCapacites`).
     * ⚠️ Le bot PROPRIÉTAIRE est celui DU HOST (`botId`) : ses serveurs, ses
     * jetons, son modèle lourd, son prompt.
     */
    function agentsMcpDuBot(botId: string): readonly PortAgentMcp[] | undefined {
      const agents = preparationMcp.services.get(botId)?.agentsDedies ?? [];
      if (agents.length === 0) return undefined;
      const outilsBot = outilsBotsParId?.get(botId);
      return agents.map((agent) => ({
        nom: agent.nom,
        serveur: agent.serveur,
        description: agent.description,
        outils: agent.outils,
        executer: createAgentMcpExecuteur({
          botId,
          serveur: agent.serveur,
          outils: agent.outils,
          // ⚠️ PORT RESTREINT à CE serveur : le sous-agent ne peut pas atteindre
          // un autre serveur déclaré par le bot.
          port: agent.port,
          // ⚠️ PROMPT RECOMPOSÉ À CHAQUE DEMANDE : identité, personnalité, prompt
          // lourd, SES outils, puis la consigne d'agent dédié (avant les règles,
          // qui gardent le dernier mot).
          systemPrompt: () => {
            const configBot = configsBots.get(botId) ?? config;
            return composerPromptLourd({
              botId,
              nom: nomDuBot(botId),
              config: configBot,
              fichiersPersonnalite: candidatsPersonnalite(
                {
                  portee: "bot",
                  chemin: outilsBot?.chemins.personalityPath ?? env.personalityPath,
                },
                {
                  portee: "instance",
                  chemin: personalityStore.filePath,
                  store: personalityStore,
                },
              ),
              consignes: portConsignes({
                botId,
                chemin: outilsBot?.chemins.consignesPath ?? env.consignesPath,
                logger,
              }),
              regles: portReglesDuBot({
                botId,
                cheminBot: outilsBot?.chemins.rulesPath ?? env.rulesPath,
                cheminInstance: rulesStore.filePath,
                logger,
              }),
              outils: agent.outils,
              // ⚠️ Consigne construite par la DÉCOUVERTE depuis les noms BRUTS des
              // outils (ses groupes) : elle n'est pas déductible des noms exposés.
              consigne: agent.consigne,
              logger,
            });
          },
          modelReference: () => liveHeavyReference(botId),
          thinking: () => llmRouting(config, botId).effective.heavy.thinking,
          cwd: env.piCwd,
          agentDir: env.piAgentDir,
          authPath: join(env.piAgentDir, "auth.json"),
          modelsPath,
          idleTimeoutMs,
          totalTimeoutMs,
          // ⚠️ MÊME CHIEN DE GARDE DÉRIVÉ que le worker lourd : il reste très
          // au-dessus de `DELAI_APPEL_OUTIL_MCP_MS` (150 s, `decouverte.ts`), donc
          // un appel MCP long n'est jamais coupé par une borne plus courte.
          toolWatchdogMs: () =>
            resolveToolWatchdogMs(
              (configsBots.get(botId) ?? config).getNumber("images.timeoutMs"),
            ),
          logger,
        }),
      }));
    }
    const optionsHostPile: PiHostOptions = {
      // ⚠️ SEUL champ AJOUTÉ par L3-d à la façade : chaque host DIT à quel bot il
      // appartient (`pi.ready` → `bot`). Aucun comportement n'en dépend.
      botId: botDuRun,
      agentDir: env.piAgentDir,
      cwd: env.piCwd,
      home: env.piHome,
      sessionsDir: env.piSessionsDir,
      systemPrompt: promptSystemePile,
      // ⚠️ PROMPT DU TOUR : la composition est RELUE à chaque tour (identité,
      // personnalité, prompt léger, outils, voix). Le host n'est donc plus figé :
      // éditer la personnalité ou un prompt prend effet au message suivant.
      promptDuTour: portPromptDuTourPile,
      settingsSeedPath: env.piSettingsSeedPath,
      modelsConfig: initialRouting.file,
      model: lightRef,
      thinking: lightThinking,
      // ⚠️ MÊME CALCUL QUE LE RUN DISTANT (`createRemoteRunTools`) : une seule
      // fonction d'options (`lightToolOptions`) et une seule politique
      // (`toolAllowlistForChat`). Le host est la conversation LOCALE : il passe
      // donc `local`, et sa liste est EXACTEMENT celle que le prompt annonce
      // (`outilsLegerPile`) — une seule liste, aucun texte divergent.
      tools: outilsLegerPile,
      // ⚠️ OUTILS MCP du bot de la pile (lot 3) : les DÉFINITIONS d'outils sont
      // fabriquées par la façade (`src/pi/sdk/mcp-tools.ts`) à partir de cette
      // liste, FIGÉE au démarrage. Absent ⇒ aucun outil MCP enregistré (et
      // l'allowlist n'en contient aucun : les deux disent la même chose).
      ...(preparationMcp.services.get(botDuRun) !== undefined
        ? {
            outilsMcp: preparationMcp.services.get(botDuRun) as NonNullable<
              PiHostOptions["outilsMcp"]
            >,
          }
        : {}),
      // ⚠️ AGENTS MCP DÉDIÉS (case « via un agent dédié ») : les serveurs cochés
      // n'exposent QUE leur outil unique `agent_mcp_<serveur>`.
      ...(() => {
        const agents = agentsMcpDuBot(botDuRun);
        return agents !== undefined ? { agentsMcp: agents } : {};
      })(),
      // ⚠️ Sans worker lourd (profil restreint), `delegation` est ABSENT : le host n'a
      // donc ni port de délégation, ni outil `delegate` (retiré aussi par le profil).
      ...(delegation ? { delegation } : {}),
      ...(agentDirectory ? { directory: agentDirectory } : {}),
      ...(secretStore ? { secrets: secretStore } : {}),
      // DEMANDE de secret : la fenêtre s'affiche dans SA conversation (session
      // légère = celle de l'utilisateur).
      ...(agentExecution ? { secretRequests: agentExecution } : {}),
      heritage: heritageStore,
      conversationArchive,
      ...(librarianConfigured
        ? {
            librarian: {
              client: librarianClient,
              archive: librarianArchive,
              // ⚠️ LECTURE du TEXTE d'une page (`POST /read`) : c'est cet outil qui
              // évite au modèle de réclamer une capture d'écran faute de texte.
              read: librarianClient,
              screenshot: librarianClient,
              shots: librarianShots,
              // ⚠️ MÊME copie que pour un run distant : une capture devient un FICHIER
              // de la conversation (donc listable, lisible et transférable), comme
              // une image générée. En local, aucun canal n'est publié : c'est
              // l'interface qui l'affiche (trame de contrôle `captured`).
              files: generatedImageFiles,
              onShot: (view: LibrarianShotView) => emitLibrarianShot(view),
              captureEnabled: () => config.getString("librarian.screenshot") === "on",
            },
          }
        : {}),
      // FICHIERS : Yuki peut RENVOYER un fichier déjà présent dans la
      // conversation (fichier reçu, ou fichier déposé pour l'utilisateur).
      files: filesService,
      // IMAGES : Yuki génère une image sur le serveur ComfyUI, la VOIT (elle peut
      // juger et régénérer) et l'utilisateur la voit dans le fil (same-origin).
      images: {
        generator: comfyGenerator,
        // ⚠️ La copie rend l'image LISTABLE, LISIBLE et TRANSFÉRABLE (elle devient
        // un fichier de la conversation, rattaché au fil). Un échec de copie
        // n'échoue pas la génération : il devient un avertissement du résultat.
        archive: generatedImageFiles,
        onImage: (view: ComfyImageView) => emitGeneratedImage(view),
        // FICHE de l'image (prompt final) : émise APRÈS l'image, affichée SOUS
        // elle. Persistée avec l'image ⇒ la carte revient complète au rechargement.
        onImageFinalPrompt: (view: ComfyImageFinalPromptView) => {
          try {
            comfyImages.attachFinalPrompt(view.id, view.finalPrompt);
          } catch (error) {
            logger.warn("comfy.image.final_prompt.failed", { error: messageOf(error) });
          }
          for (const listener of [...imageFinalPromptListeners]) {
            try {
              listener(view);
            } catch {
              // Un client en échec ne doit pas interrompre les autres.
            }
          }
        },
        styles: {
          candidates: () => comfyWorkflows.candidates(),
          enabled: () => config.getString("images.baseUrl").trim() !== "",
        },
        // ⚠️ CONSIGNES D'ÉCRITURE par workflow : elles vivent AVEC le workflow
        // (même fichier `comfy/workflows.json`) et ne sont servies QU'À LA
        // DEMANDE, par l'outil `consulter_workflow` — jamais dans le prompt
        // système, jamais dans la scène, jamais dans le graphe posté à ComfyUI.
        workflows: {
          candidates: () => comfyWorkflows.candidates(),
          documentationOf: (name: string) => comfyWorkflows.get(name)?.documentation ?? "",
        },
      },
      // ⚠️ PAS de `personality` : la personnalité du bot est déjà COMPOSÉE dans
      // `promptSystemePile` (une seule source, `prompts.personnalite`). Le store
      // `personalityStore` n'est plus injecté à chaque tour : il ne sert plus qu'à
      // amorcer la clé quand elle n'est pas renseignée.
      // ⚠️ RÈGLES : port RÉSOLU (fichier du bot → fichier d'instance), relu à
      // chaque tour. C'est CE port — et non `rulesStore` (fichier d'instance) —
      // qui fait que les règles du bot de la pile sont réellement injectées.
      rules: portReglesPile,
      // ⚠️ CONSIGNES DURABLES (`<consignes>` / `<faits>` insérés à chaque tour
      // après la personnalité, plus les quatre outils d'écriture directe). Le
      // fichier est CELUI DE CE BOT : aucun autre bot ne peut l'écrire.
      consignes: portConsignesPile,
      // DRAIN GROUPÉ des notifications de sources : le host demande le bloc
      // `<sources>` au DÉBUT de chaque tour (jamais pendant) et le fusionne dans
      // l'envoi de ce tour — un seul `send`, donc pas de rafale de tours.
      sources: sourcesService,
      // ⚠️ ENVOI PROGRAMMÉ (`programmer_envoi`, lot 28) : depuis la conversation LOCALE
      // aussi — c'est même le cas le plus fréquent (« poste ça à 16h10 » se dit dans le
      // fil, même si la publication vise un canal).
      envoisProgrammes: portEnvoisProgrammes,
      // ⚠️ TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : « à 8 h, résume-moi le journal ».
      // Le résultat revient dans CETTE conversation (elle existe encore), et le fil n'est
      // jamais renommé « Déclencheurs » (`perso`).
      planifierTache: portPlanificationTache,
      eventSource: delegation,
      llmAvailable: () => resolveAvail().isAvailable("light"),
      memory: memoryService,
      // ⚠️ BORNE DES IMAGES SUR LE FIL : le SDK renvoie TOUT l'historique à
      // chaque tour, donc une image rendue par un outil repartait à chaque
      // tour suivant (`500 request entity too large`, contexte texte pourtant
      // minuscule). Relue à chaque appel ⇒ réglage `apply: hot`.
      imageRequestBudgetBytes: () => config.getNumber("files.imageRequestBudgetBytes"),
      // RÉACTIONS : le modèle les VOIT au tour suivant (prompt système, borné),
      // sans qu'aucun tour ne soit déclenché. Lecture seule depuis l'extension.
      reactions: reactionStore,
      logger,
    };
    // ⚠️ ⚠️ CE QUE CE BLOC GARANTIT : avec UN bot actif, `hostsBots.duRun`
    // EST le host d'aujourd'hui, construit avec `optionsHostPile` tel quel
    // (`sessionsDir` de l'`Env` du démarrage, prompt de `config`, et les MÊMES
    // ports — `===`). Les hosts des autres bots ne changent RIEN à `host` :
    // routes d'instance, `getSubsystems` et transport WS continuent de le lire.
    // ⚠️ Un bot ÉTEINT n'est pas dans `bots.aDemarrer` : il n'a donc ni pile
    // (L3-c) ni host — rien n'est ouvert en son nom.
    hostsBots = new HostsBots<PiHost>({
      pile: botDuRun,
      bots: bots.aDemarrer.map((entree) => entree.id),
      optionsPile: optionsHostPile,
      creer: options => {
        const botId = options.botId ?? config.botId;
        const routing = llmRouting(config, botId);
        return createPiHost({ ...options, modelsConfig: routing.file, model: routing.models.light.reference,
          thinking: routing.effective.light.thinking, llmAvailable: () => resolveAvail(botId).isAvailable("light") });
      },
      // ⚠️ Contexte d'un AUTRE bot : sa pile (L3-c, ouverte UNE fois ici),
      // SON `Env` (celui de la pile, par identité), sa configuration (L3-a) et
      // ses outils (L3-b). Un bot indisponible est journalisé puis ÉCARTÉ —
      // jamais un host à moitié construit, jamais d'échec du démarrage.
      contexte: (botId) => {
        let pile: PileSourcesBot;
        try {
          pile = fabriquePiles.ouvrir(botId);
        } catch (error) {
          logger.warn("bots.host.pile_indisponible", {
            bot: botId,
            error: messageOf(error),
          });
          // ⚠️ LOT 38 : on ne rend plus `undefined` (qui ne laisse qu'un message
          // générique). La CAUSE réelle remonte à `HostsBots`, qui la RETIENT et
          // la rend dans `GET /api/bots` — c'est elle que lit l'utilisateur.
          throw new Error(`sa pile de sources n'a pas pu être ouverte : ${messageOf(error)}`);
        }
        const configBot = configsBots.get(botId);
        const outils = outilsBots.get(botId);
        // ⚠️ LOT 36 (L11) : la MÉMOIRE de CE bot (son service, ses stores) —
        // jamais celle du bot du run. Le port est retiré si elle manque.
        const memoire = servicesMemoire?.pour(botId);
        const portDelegation = delegationPourBot(botId);
        const sourceEvenements = evenementsDuBotPour(botId);
        return {
          botId,
          env: pile.env,
          // ⚠️ NOMS des AUTRES bots (capturés au démarrage) : sert à SIGNALER une
          // personnalité qui cite un autre bot, jamais à la bloquer.
          autresBots: autresBotsDuBot(botId),
          // ⚠️ NOM du bot : c'est l'identité injectée dans SON prompt
          // (`<identite>`) — jamais un nom en dur, jamais celui d'un autre bot.
          nom: nomDuBot(botId),
          // ⚠️ ALLOWLIST FINALE de CE bot : le prompt de son host annonce
          // exactement ce qu'il a, et son `tools` est cette même liste.
          outilsAutorises: outilsLegerDuBot(botId),
          // ⚠️ OUTILS MCP DE CE BOT (lot 3) : ses serveurs, ses jetons — jamais
          // ceux du bot du run.
          ...(preparationMcp.services.get(botId) !== undefined
            ? {
                outilsMcp: preparationMcp.services.get(botId) as NonNullable<
                  PiHostOptions["outilsMcp"]
                >,
              }
            : {}),
          // ⚠️ AGENTS MCP DÉDIÉS DE CE BOT (ses serveurs cochés, ses jetons) :
          // jamais ceux du bot du run.
          ...(() => {
            const agents = agentsMcpDuBot(botId);
            return agents !== undefined ? { agentsMcp: agents } : {};
          })(),
          ...(configBot !== undefined ? { config: configBot } : {}),
          ...(outils !== undefined ? { outils } : {}),
          // ⚠️ FICHIER D'AMORÇAGE HISTORIQUE (`<state>/personality.md`) : sans lui,
          // un bot dont le texte vit encore là (instance migrée à moitié ou
          // surchargée) retombe sur le DÉFAUT LIVRÉ — c'est la régression du
          // 2026-11-14. Même fichier pour TOUS les bots, aucun cas particulier.
          personnaliteInstance: {
            portee: "instance",
            chemin: personalityStore.filePath,
            store: personalityStore,
          },
          // ⚠️ FICHIER D'INSTANCE HISTORIQUE DES RÈGLES (`<state>/rules.md`) :
          // même résolution que la personnalité — fichier DU BOT d'abord, puis
          // ce fichier, puis rien. Même fichier pour TOUS les bots, aucun cas
          // particulier (lecture seule : on ne déplace ni n'écrase rien).
          reglesInstance: { portee: "instance", chemin: rulesStore.filePath },
          pile,
          ...(memoire !== undefined ? { memoire } : {}),
          ...(portDelegation !== undefined ? { delegation: portDelegation } : {}),
          ...(sourceEvenements !== undefined ? { eventSource: sourceEvenements } : {}),
          // ⚠️ LOT 36 (L6) : le service d'exécution DE CE BOT (même store, même
          // hub, même TLS 9443 — seule la visibilité `AgentRecord.bots` change).
          // ⚠️ Le port n'est posé que si l'INSTANCE en donne un au bot du run
          // (`optionsHostPile.execution`) : sinon un bot secondaire gagnerait un
          // outil que le bot du run n'a pas. Un bot n'hérite JAMAIS celui d'un
          // autre (la visibilité y est figée sur un autre bot).
          ...(optionsHostPile.execution !== undefined &&
          executionsAgents?.pour(botId) !== undefined
            ? { execution: executionsAgents.pour(botId) as NonNullable<PiHostOptions["execution"]> }
            : {}),
        };
      },
      logger,
    });
    host = hostsBots.duRun;
    /**
     * ⚠️ AUDIT 2026-11-20 (③) — le balayeur lit désormais l'état RÉEL des hosts.
     *
     * `HostsBots.estDemarre` est relu à CHAQUE tick : un bot démarré (ou arrêté) à
     * chaud par l'interface est pris en compte au tick suivant, sans redémarrage.
     * Le bot de la PILE est toujours dit démarré (c'est `main()` qui le démarre).
     */
    hostEstDemarre = (botId) => hostsBots?.estDemarre(botId) ?? botId === botDuRun;
    /**
     * ⚠️ LOT 36 (L8/L9) — L'ÉTAT RÉEL DES BOTS, ET LEUR CYCLE DE VIE.
     *
     *  - `etat()` lit ce qui TOURNE (host démarré, sessions comptées, worker
     *    construit) — jamais le champ `actif` du registre, qui décrit seulement
     *    ce que le bot DOIT faire ;
     *  - `demarrer()` OUVRE la pile puis DÉMARRE le host (construit au besoin) :
     *    sans la pile, un host n'aurait ni sources ni envois, et allumer un bot
     *    créé après le démarrage ne produirait rien ;
     *  - `arreter()` fait l'inverse en fermant tout ce qui tourne pour CE bot
     *    (`src/bots/arret.ts` : run, sources, host, mémoire, pile).
     *
     * ⚠️ Le bot PRINCIPAL est refusé par les deux : c'est l'instance elle-même.
     */
    const hostsPourCycle = hostsBots;
    const fabriqueMemoirePourArret = fabriqueMemoireBots;
    executionBots = new ExecutionBots({
      botDuRun,
      hosts: hostsPourCycle,
      // ⚠️ Ouvre la pile du bot : plus AUCUN refus de plafond depuis la décision
      // utilisateur du 2026-11-13 (tous les bots `actif` démarrent).
      ouvrirPile: (botId) => sourcesParBot.pourBot(botId),
      fermerPile: (botId) => {
        fabriquePiles.fermerBot(botId);
        sourcesParBot.oublier(botId);
        canauxBots?.oublier(botId);
        workersLourds?.oublier(botId);
      },
      sessions: (botId) =>
        botId === botDuRun
          ? sessionsCount
          : compterSessionsPi(bots.envInstance.piSessionsDir, botId),
      workers: { a: (botId) => workersLourds?.a(botId) ?? false },
      // ⚠️ L10 : démarrer un bot REBRANCHE ses plateformes (ses jetons) ; un échec
      // est journalisé et n'annule pas le démarrage de son host.
      connecterPlateformes: async (botId) => {
        await adaptateursChat.connecterBot(botId);
      },
      etapesArret: (botId) => ({
        // ⚠️ L10 : la connexion de plateforme DU BOT s'arrête avec lui (ses
        // sockets, son balayeur de miroir) — sans toucher celles des autres.
        plateforme: async () => {
          await adaptateursChat.deconnecterBot(botId);
        },
        // Mémoire : les INDEX du bot sont fermés (aucune écriture tardive). Le
        // drain d'un service mémoire par bot n'existe pas encore (L3-b fournit
        // les stores) : on ne prétend donc pas drainer un service absent.
        ...(fabriqueMemoirePourArret?.estOuvert(botId) === true
          ? {
              memory: () => {
                // ⚠️ LOT 36 (L11) : le SERVICE du bot est oublié en même temps que
                // ses stores (un redémarrage reconstruit un service NEUF, adossé
                // aux stores réouverts — jamais un service sur un index fermé).
                servicesMemoire?.oublier(botId);
                fabriqueMemoirePourArret?.fermerBot(botId);
              },
            }
          : {}),
      }),
      logger,
    });
    // ⚠️ Les routes lisent CE port : `GET /api/bots` joint l'état réel et
    // `PATCH /api/bots/<id>/actif` démarre/arrête pour de vrai.
    botsAdmin.execution = executionBots;
    logger.info("bots.execution.pret", { pile: botDuRun });
    // ⚠️ RÉVEIL DES JOBS — INVARIANT : **dans un canal, UN SEUL RÉDACTEUR, le tour de
    // Yuki** (`docs/lot18-chat.md`). Un job terminé doit être ANNONCÉ là où son auteur
    // attend, mais le serveur n'écrit jamais à sa place : le rapport est INJECTÉ comme
    // message dans la conversation du canal, Yuki le lit et sa RÉPONSE est publiée
    // (`wakeReport` des adaptateurs).
    //  - conversation LOCALE ⇒ le host Pi, à l'IDENTIQUE (il refuse une session qu'il
    //    n'a pas ouverte, `src/pi/sdk-host.ts` : un canal n'est pas une session Pi) ;
    //  - conversation de CANAL ⇒ `wake`, et le texte publié n'est qu'un REPLI dit
    //    quand le tour n'a pas pu avoir lieu (`createChannelAwareWaker`).
    /**
     * ⚠️ LOT 36 (L11) — LE RÉVEIL EST CELUI DU BOT QUI A DÉLÉGUÉ.
     *
     * Un rapport réveille LE bot qui l'attend : le host de `kohai` pour un job de
     * `kohai`, et le canal est publié avec SON jeton (`L10`). Le bot de la PILE
     * garde exactement le réveil d'avant L11 (`fallback: host`, identité `===`).
     */
    const creerReveilJob = (botId: string, local: LightWaker): LightWaker =>
      createChannelAwareWaker({
        fallback: local,
        // ⚠️ RÉVEIL : le rapport entre dans la conversation du canal comme message
        // SYSTÈME (`frameRapportSysteme`) ; les fichiers du job y sont rattachés pour
        // que Yuki puisse les publier. Le tour est borné par l'adaptateur (`ReplyLimiter`).
        wake: async (request) => {
          const plateforme = mirrorPlatformOf(request.conversationId);
          if (!plateforme) {
            throw new Error(
              `Conversation « ${request.conversationId} » : la plateforme du canal est inconnue.`,
            );
          }
          // ⚠️ L'adaptateur du BOT (son jeton) : un rapport de `kohai` ne peut pas
          // être publié sous l'identité de `yuki`.
          const adapter =
            botId === botDuRun ? getAdapter(plateforme) : adaptateursChat.pour(botId, plateforme);
          if (!adapter?.wakeReport) {
            throw new Error(
              `La plateforme « ${plateforme} » ne sait pas réveiller Yuki dans un canal.`,
            );
          }
          await adapter.wakeReport(request);
        },
        // ⚠️ REPLI (SEUL cas où le serveur parle) : MÊME chemin que `envoyer_fichier`
        // (`envoyerDansCanal`), donc aucun second mécanisme de publication — avec le
        // bot demandeur, donc son jeton.
        post: (conversationId, text, fichiers) =>
          envoyerDansCanal(conversationId, text, fichiers, undefined, botId),
        logger,
      });
    const jobReportWaker = creerReveilJob(botDuRun, host);
    /**
     * Réveil d'un bot, résolu À CHAQUE usage :
     *  - le bot de la PILE rend le réveil d'avant L11 (identité `===`) ;
     *  - un bot secondaire rend le sien, avec SON host — et le host est relu à
     *    chaque `send` (un bot arrêté puis redémarré a un host NEUF, `L8/L9`).
     *
     * ⚠️ Les réveils sont mémoïsés pour garder l'ORDRE des rapports d'un même
     * canal (file par conversation, `createChannelAwareWaker`).
     */
    const reveilsParBot = new Map<string, LightWaker>([[botDuRun, jobReportWaker]]);
    const reveilDuBot = (botId: string | undefined): LightWaker | undefined => {
      if (botId === undefined || botId === botDuRun) return jobReportWaker;
      const existant = reveilsParBot.get(botId);
      if (existant !== undefined) return existant;
      const hoteDuBot: LightWaker = {
        send: (sessionId, text, opts) => {
          const courant = hostsBots?.pourDemarre(botId) ?? hostsBots?.pour(botId);
          if (courant === undefined) {
            throw new Error(`Le host du bot « ${botId} » n'est pas disponible.`);
          }
          return courant.send(sessionId, text, opts);
        },
      };
      const reveil = creerReveilJob(botId, hoteDuBot);
      reveilsParBot.set(botId, reveil);
      return reveil;
    };
    // ⚠️ `delegation` peut manquer (profil restreint ⇒ aucun worker lourd) : le
    // réveil est alors inutile, puisque rien ne peut être délégué.
    delegation?.setWaker(jobReportWaker);
    delegation?.setWakerPour(reveilDuBot);
    // ⚠️ Même réveil pour l'ARCHIVAGE du libraire : `archive_libraire` rend la
    // main tout de suite et son issue est rapportée plus tard — dans le canal
    // quand l'archivage a été demandé depuis un canal.
    librarianArchive.setWaker(jobReportWaker);
    // Réveil du modèle en fin de commande VALIDÉE : rapport synthétique portant
    // stdout/stderr/code de sortie, corrélé par `approval_id` (éphémère côté
    // humain : ni transcript, ni snapshot, ni rejeu, ni mémoire).
    // ⚠️ Aucune commande ne peut être approuvée depuis un canal (les outils à
    // approbation sont retirés de la politique distante), donc ce réveil ne
    // concerne en pratique que les conversations locales.
    agentExecution?.setWaker(jobReportWaker);
    // ⚠️ LOT 36 (L6) : le réveil de fin de commande est posé sur TOUS les bots
    // (sans lui, une commande validée dans un bot secondaire ne serait jamais
    // rapportée à son modèle).
    executionsAgents?.pourChacun((execution) => execution.setWaker(jobReportWaker));

    host.subscribeAll((event) => {
      if (event.type === "state") {
        activeRuns = event.state === "streaming" ? 1 : 0;
      }
    });

    try {
      await host.start();
      piStatus = "ready";
      sessionsCount = (await host.listSessions()).length;
    } catch (error) {
      piStatus = "error";
      logger.error("pi.start.failed", { error: messageOf(error) });
    }

    // SOURCES : le host est prêt ⇒ on branche le réveil (tour `lancer`) et le
    // suivi des réponses (attachées aux entrées de la boîte, jamais dans un fil).
    sourcesService.setWaker(host);
    // ⚠️ AUDIT 2026-11-20 (③) — UN REDÉMARRAGE PENDANT L'EXÉCUTION NE DOIT PAS ÊTRE MUET.
    // Une tâche ponctuelle désarmée avant lancement garde le motif « en cours d'exécution »
    // si le processus meurt pendant le job : on le remplace par « interrompue : … » et on
    // écrit un événement `echec` dans le journal DU BOT (jamais un état qui ment à vie).
    sourcesService.signalerTachesInterrompues();

    // ⚠️ LOT 36 (L3-d) : LES HOSTS DES AUTRES BOTS DÉMARRENT APRÈS LE PRINCIPAL.
    // Chacun a SES sessions (`<pi>/agent/sessions/<bot>`) et SON prompt : leurs
    // conversations ne peuvent donc pas se mélanger avec celles du bot du run.
    // ⚠️ Un échec est JOURNALISÉ (`bots.host.start.failed`) et n'empêche ni le
    // bot du run de servir, ni les autres bots de démarrer — le bilan nomme les
    // deux listes.
    const demarrageHostsBots = await hostsBots.demarrerAutres();
    // ⚠️ LOT 38 — LA RAISON DES ÉCHECS VA DANS L'ÉTAT D'EXÉCUTION. Un échec
    // seulement journalisé laissait l'interface dire « erreur au démarrage »
    // sans jamais dire pourquoi (bouton « Réessayer » à l'aveugle).
    executionBots?.noterErreurs(demarrageHostsBots.raisons);

    // MOTEUR HORLOGE (lot 2) — UN SEUL `setInterval` de 30 s (`DeclencheurBalayeur`),
    // démarré SEULEMENT quand un host existe : sans modèle, un passage planifié
    // n'aurait personne à réveiller (il serait journalisé `echec` à chaque tir).
    // ⚠️ L'état (`prochainPassage`, `dernierPassage`, `actif`, `toursDuJour`) est
    // PERSISTÉ dans `sources.json` : le premier balayage traite un passage manqué
    // pendant l'arrêt (règle de rattrapage : une fois si < 1 h, sinon sauté).
    // ⚠️ MOTEUR HORLOGE — LE DÉCLENCHEUR CRÉE **DIRECTEMENT UN JOB LOURD**
    // (décision 2026-11-04) : pas de tour de conversation, pas de délégation
    // depuis le rôle léger (qui n'a aucun outil d'action). Le worker lourd a déjà
    // tout ; son résultat est publié dans le fil « Déclencheurs » par
    // `host.publierMessage` (message assistant persisté, sans tour de modèle).
    // ⚠️ Un job ne peut PAS créer de déclencheur : le worker lourd n'a aucun outil
    // pour cela (anti-enchaînement structurel).
    /**
     * Ports du moteur horloge, PARTAGÉS par les services de TOUS les bots (une
     * seule délégation, un seul store de fichiers) — seul le `sources.json` lu et
     * écrit change d'un bot à l'autre.
     */
    /**
     * ⚠️ LOT 36 (L11) — LES PORTS DES DÉCLENCHEURS SONT CEUX DU BOT.
     *
     * Un déclencheur de `kohai` crée un job attribué à `kohai` (`botId` du job)
     * et publie son résultat dans le fil « Déclencheurs » DE `kohai` (son
     * `sources.json`, son host). Un seul contrat : la fonction est appelée par
     * service de bot, avec l'identifiant de ce bot.
     */
    const portsDeclencheurPour = (
      botId: string,
    ): Parameters<SourcesService["setDeclencheurPorts"]>[0] | undefined => {
      if (delegation === undefined) return undefined;
      const serviceDelegation = delegation;
      return {
        jobs: {
          delegate: (request) =>
            serviceDelegation.delegate({
              task: request.task,
              ...(request.context !== undefined ? { context: request.context } : {}),
              background: request.background !== false,
              lightSessionId: request.lightSessionId,
              // ⚠️ L11 : le job d'un déclencheur appartient au BOT DU DÉCLENCHEUR.
              botId,
              ...(request.origin !== undefined ? { origin: request.origin } : {}),
            }),
          cancelJob: (jobId) => serviceDelegation.cancelJob(jobId),
        },
        publication: {
          // ⚠️ LOT 31 — les FICHIERS du résultat voyagent DANS LE TEXTE (marqueurs
          // `[fichier] …` ajoutés par le service) : c'est ce qui rend la carte du
          // résultat cliquable et la fait survivre au rechargement. Le troisième argument
          // porte la même information sous forme structurée, pour un rendu natif futur ;
          // `publierMessage` n'en a pas besoin (il persiste le texte tel quel).
          publier: async (sessionId, texte, fichiers) => {
            // ⚠️ L11 : le host DU BOT (son JSONL, ses sessions). Le bot du run
            // reste `host`, par identité.
            const cible =
              botId === botDuRun ? host : (hostsBots?.pourDemarre(botId) ?? hostsBots?.pour(botId));
            if (!cible) throw new Error("Le host Pi n'est pas disponible.");
            if (typeof cible.publierMessage !== "function") {
              throw new Error(
                "Ce host ne sait pas publier dans une conversation sans tour de modèle.",
              );
            }
            void fichiers;
            await cible.publierMessage(sessionId, texte);
          },
        },
        // ⚠️ LOT 31 — MÉTADONNÉES des fichiers du résultat : c'est le service qui rend les
        // marqueurs `[fichier] <id> <nom> (<n> octets)`, donc la carte cliquable.
        fichier: (fichierId) => filesStore.get(fichierId),
      };
    };
    const portsDeclencheurSources = portsDeclencheurPour(botDuRun);
    if (portsDeclencheurSources !== undefined) {
      sourcesService.setDeclencheurPorts(portsDeclencheurSources);
      // Le RÉSULTAT d'un job de déclencheur ne réveille PAS le léger : il part
      // par le port des déclencheurs (publier / se taire / éteindre) DU BOT.
      delegation?.setDeclencheurs({
        recevoirResultat: (record) => sourcesService.recevoirResultat(record),
      });
      delegation?.setDeclencheursPour((botId) => {
        if (botId === undefined || botId === botDuRun) {
          return { recevoirResultat: (record) => sourcesService.recevoirResultat(record) };
        }
        try {
          // ⚠️ La pile du bot porte SON service (`sources.json` du bot) : le
          // résultat se publie donc dans SON fil « Déclencheurs ».
          const pile = sourcesParBot.pourBot(botId);
          return { recevoirResultat: (record) => pile.service.recevoirResultat(record) };
        } catch (error) {
          logger.warn("delegation.declencheur.bot_indisponible", {
            bot: botId,
            error: messageOf(error),
          });
          return undefined;
        }
      });
    }

    // ⚠️ LOT 35j — BRANCHEMENT DES SERVICES DES AUTRES BOTS : une pile ouverte à
    // la demande (webhook, `?bot=` de la page des bots) doit elle aussi pouvoir
    // réveiller un tour et lancer un job. Sans cela, ses déclencheurs seraient
    // « en veille » pour toujours : le balayeur les verrait, mais personne ne
    // pourrait les exécuter. Les ports de délégation sont PARTAGÉS ; le HOST, non
    // (audit 2026-11-20, ④ : `hostDuBot` ou un refus nommé, jamais celui de l'instance).
    brancherServiceSources = (service, botId) => {
      // ⚠️ AUDIT 2026-11-20 (④) — **AUCUN REPLI** sur le host de l'INSTANCE.
      // Le repli sur le host de l'INSTANCE faisait interroger les sessions d'un AUTRE bot :
      // `sessionAlive` répondait `false`, le `sessionId` de la tâche était EFFACÉ, et le
      // fil « Déclencheurs » était créé chez le bot du run. Un bot sans host démarré
      // reçoit donc un waker de REFUS nommé (`bot_sans_host`, `hoteSansHost`) : la tâche
      // est refusée puis RÉARMÉE par le balayeur, et rien n'est publié ailleurs.
      const hote = hostDuBot(botId) ?? hoteSansHost(botId);
      service.setWaker(hote);
      // ⚠️ AUDIT 2026-11-20 (③) : tâche interrompue par un arrêt du processus (par bot).
      service.signalerTachesInterrompues();
      // ⚠️ LOT 36 (L11) : les ports sont ceux DU BOT (job attribué à ce bot,
      // résultat publié chez lui) — jamais ceux du bot du run.
      const ports = portsDeclencheurPour(botId);
      if (ports !== undefined) service.setDeclencheurPorts(ports);
    };
    for (const enAttente of servicesSourcesEnAttente.splice(0)) {
      brancherServiceSources(enAttente.service, enAttente.botId);
    }
    logger.info("sources.bots.prets", {
      bot_actif: botDuRun,
      piles: fabriquePiles.ouvertes().length,
      autres: fabriquePiles.ouvertes().filter((pile) => pile.botId !== botDuRun).length,
      // ⚠️ LOT 36 (L3-d) : QUELS hosts existent et lesquels ont démarré — des
      // identifiants seulement, jamais un contenu. C'est ce que vérifie le
      // démarrage réel (`bots.hosts`, `bots.hosts.demarres` en amont).
      hosts: hostsBots?.ids().join(",") ?? "",
      hosts_demarres: demarrageHostsBots.demarres.join(","),
      hosts_echecs: demarrageHostsBots.echecs.join(","),
    });

    /**
     * Lot 35e — RÉTENTION des archives de bots supprimés : la purge est faite
     * par le balayeur, JAMAIS par un minuteur dédié. On la limite à une passe
     * par heure : parcourir `bots-supprimes/` à chaque tick de 30 s serait du
     * travail inutile pour un dossier qui ne change qu'à une suppression.
     */
    let dernierePurgeArchives = 0;
    const INTERVALLE_PURGE_ARCHIVES_MS = 3_600_000;
    /**
     * ⚠️ LOT 35j — UN SEUL BALAYEUR POUR TOUS LES BOTS (`BalayeurBots`) : il
     * possède l'UNIQUE `setInterval` et demande à chaque tick la liste des bots à
     * balayer (`sourcesParBot.ciblesBalayage`). Un bot inactif, ARRÊTÉ, ou sans la
     * capacité d'exécuter quoi que ce soit (`workerLourdAutorise`,
     * `src/bots/profils.ts`), n'y figure pas : ses sources ne tirent donc pas, sans
     * minuteur par bot.
     * ⚠️ AUDIT 2026-11-20 (③) : la liste suit l'état RÉEL (`estDemarre`), pas la
     * liste figée au boot — un bot activé à chaud tire ses tâches au tick suivant.
     * Les règles qui ne sont PAS par bot (rétention des archives de bots
     * supprimés, consolidation hebdomadaire) restent ici, exécutées UNE fois par
     * tick.
     */
    declencheursBalayeur = new BalayeurBots({
      bots: { cibles: () => sourcesParBot.ciblesBalayage() },
      // ⚠️ PAS de `journal` ici (audit 2026-11-20, ②) : chaque cible porte le SIEN
      // (`CibleBalayage.journal`, `state/bots/<id>/declencheurs-journal.jsonl`).
      // Un journal unique aurait mélangé les `saut` / `plafond` / `desactive` de
      // tous les bots dans le fichier de la pile — et, avant ce correctif, dans
      // AUCUN fichier (l'option n'était pas fournie).
      // ⚠️ Les ENVOIS PROGRAMMÉS (lot 28) sont désormais exécutés PAR LE BALAYEUR
      // DU BOT (`CibleBalayage.envoisProgrammes`) : chaque bot a SON
      // `envois-programmes.json`, et un bot ne peut pas publier l'envoi d'un autre.
      // ⚠️ CONSOLIDATION HEBDOMADAIRE (lot 29) : port branché sur CE balayeur.
      // Aucun second `setInterval`, aucune `SourceRecord` : la passe est un
      // rendez-vous planifié, pas une source.
      // ⚠️ LOT 35i : le port pilote l'ORDONNANCEUR multi-bots (une passe à la
      // fois, curseur persisté, reprise au tick suivant) — pas seulement le bot
      // actif.
      passeHebdo: {
        executerSiDu: (maintenant) =>
          consolidationBots?.executerSiDu(maintenant) ?? Promise.resolve(),
      },
      // ⚠️ RÉTENTION DES ARCHIVES DE BOTS SUPPRIMÉS (lot 35e) : 3 mois, purgés
      // par CE balayeur — aucun minuteur nouveau. Un dossier de plus de 90 jours
      // est effacé (journal `bot.archive.purged`) ; 89 jours survit. La purge ne
      // tourne qu'une fois par heure (elle parcourt un dossier, inutile de le
      // faire à chaque tick de 30 s).
      archivesBots: {
        purger: (maintenant) => {
          if (maintenant - dernierePurgeArchives < INTERVALLE_PURGE_ARCHIVES_MS) return 0;
          dernierePurgeArchives = maintenant;
          return purgerArchivesBots({
            stateDir: env.mountPoints.state,
            maintenant,
            // ⚠️ LOT 35i : les sessions Pi archivées (`sessions-pi/`) partent avec
            // l'archive, et un marqueur fait purger celles qui n'avaient pas pu
            // être copiées (jamais une conversation survivante en silence).
            piSessionsDir: env.piSessionsDir,
            logger,
          }).purges.length;
        },
      },
      logger,
      now: () => Date.now(),
    });
    declencheursBalayeur.start();
    logger.info("sources.balayeur.started", {
      interval_ms: 30_000,
      // ⚠️ Une seule horloge, N bots : le nombre de bots balayés est un
      // diagnostic (un bot sans capacité n'y est pas).
      bots: sourcesParBot.ciblesBalayage().length,
      planifies: sourcesStore
        .list()
        .filter((record) => record.declencheur.type === "planning").length,
    });

    // --- Providers / modèles LLM : rechargement À CHAUD (`apply: hot`) ------
    // Un changement de FOURNISSEUR (`baseUrl`/`api`), de modèle, de réflexion ou
    // de clé ne doit PLUS exiger de redémarrage. On observe le store : dès qu'un
    // de ces champs change, on réécrit `models.json`, on rafraîchit le runtime de
    // modèles PARTAGÉ (providers reconstruits EN PLACE) et on re-résout le
    // modèle de conversation. Les runs EN COURS se terminent avec leur
    // fournisseur/modèle d'origine ; le changement s'applique au PROCHAIN run /
    // au prochain job de fond (toutes les références sont relues « vivantes »).
    // ⚠️ La signature porte le FICHIER ENTIER (`models.json`) et les rôles résolus
    // DU BOT : modifier un modèle du catalogue (réflexion, vision, nom, contexte)
    // change la signature de TOUS les bots, donc `models.json` est réécrit et le
    // runtime rafraîchi pour chacun — y compris le bot de la pile.
    const signatures = new Map(
      (hostsBots?.ids() ?? [config.botId]).map(id => [id, signatureRouting(llmRouting(config, id))]),
    );
    let pending = Promise.resolve();
    stopLlmHotReload = config.subscribe(() => {
      refreshSecretValues();
      for (const id of hostsBots?.ids() ?? [config.botId]) {
        const target = hostsBots?.pour(id) ?? host;
        const routing = llmRouting(config, id);
        const next = signatureRouting(routing);
        if (!target?.applyLlmConfig || signatures.get(id) === next) continue;
        signatures.set(id, next);
        for (const degrade of routing.degrade) {
          logger.warn("llm.role.modele_introuvable", {
            bot: id,
            role: degrade.role,
            code: degrade.code,
            modele: degrade.modeleId,
          });
        }
        pending = pending.then(async () => {
          await target.applyLlmConfig?.({ modelsConfig: routing.file, conversationModel: routing.models.light.reference,
            conversationThinking: routing.effective.light.thinking });
        }).catch((error: unknown) => {
          signatures.delete(id);
          logger.error("llm.model.reload.failed", { bot: id, error: messageOf(error) });
        });
      }
    });

    transport = createWsTransport({
      host,
      // ⚠️ LOT 36 (L4) — LES HOSTS PAR BOT : c'est ce qui rend un second bot
      // JOIGNABLE depuis l'interface. Une trame SANS `botId` reste servie par
      // `host` (le bot du run, objet inchangé) ; une trame qui en porte un est
      // servie par `pourDemarre(botId)` — un bot inconnu ou arrêté est REFUSÉ en
      // le nommant, jamais remplacé par le bot du run.
      ...(hostsBots ? { hosts: hostsBots } : {}),
      logger,
      serverVersion: env.version,
      replayBufferSize: config.getNumber("transport.replayBuffer"),
      replayBufferBytes: config.getNumber("transport.replayBytes"),
      // ⚠️ FUSEAU DES HORODATAGES (`ui.timeZone`, défaut UTC) : il remplace le
      // fuseau du NAVIGATEUR que portait la trame `message` (`tz`). Une seule
      // autorité pour les prompts, le fil de canal et la trame `welcome`.
      timeZone: { current: fuseauHorodatage },
      // « Continuer dans une conversation dédiée » : appel LLM ISOLÉ (session
      // éphémère en mémoire) NOURRI avec le transcript, sur le compte LOURD
      // quand il est disponible — appel LONG et exigeant, qui ne doit pas
      // occuper l'unique slot du léger réservé à la conversation — avec repli
      // sur le léger. La référence est RELUE à chaque appel ⇒ un changement de
      // modèle s'applique sans redémarrage. Aucun tour n'est exécuté dans la
      // conversation d'origine : elle n'est jamais polluée ni modifiée.
      recap: input => createRecapService(
        createSdkRecapWriter({
          cwd: env.piCwd,
          agentDir: env.piAgentDir,
          authPath: join(env.piAgentDir, "auth.json"),
          modelsPath,
          modelReference: () =>
            memoryWriteModelReference({
              heavyAvailable: resolveAvail(input.botId).isAvailable("heavy"),
              heavyRef: liveHeavyReference(input.botId),
              lightRef: liveLightReference(input.botId),
              logger,
              usage: "recapitulatif",
            }),
          // Récapituler est une tâche de FIDÉLITÉ (restitution) : la réflexion
          // suit `llm.<role>.thinking` du modèle RÉELLEMENT retenu (lourd, ou
          // léger en repli) — jamais un `off` figé.
          thinking: () =>
            resolveAvail(input.botId).isAvailable("heavy")
              ? liveHeavyThinking(input.botId)
              : liveLightThinking(input.botId),
          timeoutMs: () => config.getNumber("recap.timeoutMs"),
          logger,
        }),
      )(input),
      // IMAGES générées : trame de contrôle `image` (aucun `seq` consommé, jamais
      // bufferisée), routée vers la SEULE conversation demandeuse. L'image est
      // servie en same-origin : la CSP n'est jamais élargie.
      ...(imagesGateway ? { images: imagesGateway } : {}),
      // FICHIERS : rattachement des fichiers joints à un message (`attach`) et
      // envoi par Yuki (trame de contrôle `file_sent`, jamais bufferisée).
      files: filesService,
      // ⚠️ VISION de la conversation : la capacité DÉCLARÉE (`/config`
      // `llm.light.vision`) est relue à CHAQUE message (apply: hot). Déclarée
      // sans vision ⇒ une image jointe est REFUSÉE avec un motif explicite au
      // lieu d'être silencieusement remplacée par « (tool image omitted…) ».
      vision: {
        conversationReceivesImages: botId => llmRouting(config, botId).effective.light.vision,
        // ⚠️ REPLI (2026-11-16) : la description est relue à CHAQUE message
        // (`apply: hot`). Sans repli configuré, la garde `file_image_vision_disabled`
        // refuse comme avant — le comportement d'origine est INCHANGÉ.
        repliConfigure: visionRepliConfigure,
        decrireImages: visionDescriber,
      },
      // TRANSFERT depuis une machine : trame de contrôle `file_received` (carte
      // cliquable « Inclure dans la discussion ») — signalement indispensable,
      // sinon l'utilisateur ignore que le fichier est sur le disque de Yuki.
      ...(agentTransfers ? { agentTransfers } : {}),
      // Épinglage des conversations : store hôte SÉPARÉ du JSONL du SDK Pi.
      // ⚠️ LOT 36 (L3-b) : c'est celui du bot de la PILE, déjà construit par la
      // Map des outils (`outilsPile.pins`) — jamais une seconde instance.
      pins: outilsPile.pins,
      // SOURCES : la trame `sessions` dit quelles sources postent dans chaque fil
      // (modale de suppression) et la suppression d'un fil RÉAFFECTE les sources
      // qui y postaient (« nouvelle conversation à chaque fois ») au lieu de les
      // laisser pointer dans le vide.
      sources: sourcesService,
      // DISCUSSIONS : trame `sessions` des CANAUX MIROIR (`kind: "remote"`,
      // `readOnly` côté interface web, `canRun`), sélection d'un canal, et refus
      // d'écriture (`conversation_lecture_seule`) / de création
      // (`creation_desactivee`) tant que le mode est distant.
      chat: chatService,
      // ⚠️ LOT 45 — LE MIROIR DU BOT AFFICHÉ : la liste des canaux distants et les
      // snapshots d'un canal passent par le service de CE bot (son miroir, ses
      // interrupteurs). Sans cette option, la trame `sessions` servait le miroir du
      // bot courant à tous les clients — d'où une barre latérale vide sur `granolaf`.
      chatPour: (botId: string) => serviceChatPourBot(botId),
      // RÉACTIONS : écrire une réaction ne déclenche AUCUN tour et n'alimente
      // jamais la synthèse vocale. Seules les RÉGULARITÉS (le même jugement sur
      // plusieurs messages) sont proposées à la mémoire — avec son filtre, son
      // `why` obligatoire et sa déduplication, jamais pour une réaction isolée.
      reactions: {
        set: (sessionId, entryId, reaction) => {
          const regularity = reactionStore.set(sessionId, entryId, reaction);
          if (regularity) rememberReactionRegularity(regularity);
          return regularity !== null;
        },
        clear: (sessionId, entryId) => reactionStore.clear(sessionId, entryId),
        forSession: (sessionId) => reactionStore.forSession(sessionId),
      },
      // Encart agents de la barre latérale (absent si le registre n'a pas démarré).
      ...(agentsGateway ? { agents: agentsGateway } : {}),
      // Validations humaines (D118) DANS la conversation : le transport route la
      // demande vers les clients de la SEULE conversation concernée. Le panneau
      // /config garde son affichage (routes HTTP) pour les cas hors conversation.
      ...(agentExecution ? { approvals: agentExecution } : {}),
      // Demandes de SECRET (`awaiting_secret`) : flux DÉDIÉ, trame de contrôle
      // éphémère routée vers la SEULE conversation (jamais une valeur).
      ...(agentExecution ? { secrets: agentExecution } : {}),
      // Captures d'écran : l'image est diffusée en trame de CONTRÔLE vers la
      // SEULE conversation demanderesse (jamais bufferisée, jamais persistée).
      // Combine les captures d'AGENTS et les captures de PAGES WEB (Libry).
      screenshots: {
        subscribeScreenshots: (listener) => {
          const offAgents = agentExecution?.subscribeScreenshots(listener);
          const offLibrarian = librarianShotBus.subscribeScreenshots(listener);
          return () => {
            offAgents?.();
            offLibrarian();
          };
        },
      },
      tts: {
        enabled: isTtsEnabled(config),
        config: {
          getString: (path) => config.getString(path),
          getNumber: (path) => config.getNumber(path),
        },
        // ⚠️ LOT 36 (L11) — LA VOIX EST CELLE DU BOT QUI PARLE : `tts.voice`,
        // `tts.emotion`, `tts.speed`, `tts.exaggeration` et `tts.cfg` sont des
        // clés `bot`. La vue d'un bot est FUSIONNÉE (surcharge + instance), donc
        // les clés d'instance (`tts.engine`, `baseUrl`, prefetch, bornes) gardent
        // leur valeur : le MOTEUR et sa connexion restent partagés.
        configPour: (botId) => {
          const cfg = botId === undefined ? config : (configsBots.get(botId) ?? config);
          return {
            getString: (path) => cfg.getString(path),
            getNumber: (path) => cfg.getNumber(path),
          };
        },
        synthesizer: segmentSynthesizer,
        resolveVoice: (id) => voiceStore.resolveVoice(id).voice,
        logger,
      },
    });

    // Notifications : on branche les DÉCLENCHEURS sur les événements réels
    // (fin de tâche de fond, validation en attente, réponse prête). Le service
    // lit la présence des clients via le transport et décide d'émettre ou non.
    stopPushTriggers = pushService?.bind({
      host,
      ...(agentExecution ? { approvals: agentExecution } : {}),
    });

    // ⚠️ FUSEAU DES HORODATAGES : on ANNONCE le changement aux clients
    // connectés (`time_zone`), sinon l'interface garderait l'ancien fuseau
    // jusqu'au prochain rechargement — alors que le serveur, lui, écrit déjà les
    // prompts dans le nouveau. Deux fuseaux pour un même instant : exactement le
    // défaut qu'on ferme.
    let fuseauCourant = fuseauHorodatage();
    stopTimeZoneReload = config.subscribe(() => {
      const suivant = fuseauHorodatage();
      if (suivant === fuseauCourant) return;
      fuseauCourant = suivant;
      transport?.notifyTimeZone?.(suivant);
      logger.info("ui.timezone.changed", { timeZone: suivant });
    });
  }

  const getSubsystems = (): SubsystemsSnapshot => {
    const availability = resolveAvail();
    // Modèles EFFECTIFS lus en direct : un changement à chaud doit se refléter
    // dans /health — afficher l'ancien modèle serait un MENSONGE.
    const live = effectiveLlmConfig(config);
    const counts =
      delegation?.counts() ??
      { running: 0, queued: 0, completed: 0, failed: 0, interrupted: 0 };
    return {
      pi: {
        status: piStatus,
        cwd: env.piCwd,
        agentDir: env.piAgentDir,
        sessionsDir: env.piSessionsDir,
        model: liveLightReference(),
        sessionsCount,
        activeRuns,
      },
      transport: {
        ws: {
          clients: transport?.clientCount() ?? 0,
          replayBufferSize: config.getNumber("transport.replayBuffer"),
        },
        sse: false,
      },
      llm: {
        light: {
          provider: availability.light.provider,
          model: live.light.model,
          status: availability.light.status,
          keyPresent: availability.light.keyPresent,
        },
        heavy: {
          provider: availability.heavy.provider,
          model: live.heavy.model,
          status: availability.heavy.status,
          keyPresent: availability.heavy.keyPresent,
        },
      },
      jobs: {
        running: counts.running,
        queued: counts.queued,
        completed: counts.completed,
        failed: counts.failed,
        interrupted: counts.interrupted,
        maxConcurrent: config.getNumber("delegation.maxConcurrent"),
      },
      // Lot 8 : état informatif du moteur TTS (jamais bloquant pour /health).
      tts: (() => {
        const report = ttsDiagnostics.cachedStatus();
        return {
          status: report.state,
          modelCount: report.modelCount,
          engine: report.engine,
        };
      })(),
    };
  };

  // Déclencheur d'arrêt gracieux, alimenté juste après la création du serveur.
  // La route `POST /api/admin/restart` le rappelle avec le motif `RESTART` :
  // l'arrêt gracieux sort alors en 75 (`EX_TEMPFAIL`) et le superviseur interne
  // (`infra/gateway/supervisor.mjs`) relance le programme SANS redémarrer le
  // conteneur — jamais via le socket Docker.
  let triggerShutdown: ((reason: string) => void) | undefined;
  const server = createServer(
    {
      env,
      report: gate.report,
      gatePassed: gate.passed,
      startedAt,
      volumes,
      getSubsystems,
      config: {
        runtime: config,
        logger,
        // ⚠️ OUTILS EFFECTIFS d'un bot (lecture seule dans l'interface) : la MÊME
        // allowlist que celle qui part au host (`outilsLegerDuBot`), donc la page
        // « Personnalité » montre la liste réellement annoncée au modèle — jamais
        // une copie susceptible de diverger.
        outilsEffectifs: (botId: string) => [...outilsLegerDuBot(botId ?? config.botId)],
        // ⚠️ LOT 3 (MCP) — ÉTAT de la découverte des serveurs MCP d'un bot : ce
        // que le bot a RÉELLEMENT obtenu au démarrage (serveurs OK + outils, ou
        // cause de l'échec). Aucun appel réseau n'est fait par cette route : la
        // découverte est FIGÉE, comme l'allowlist.
        etatMcp: (botId: string) =>
          preparationMcp.etatParBot.get(botId === "" ? config.botId : botId) ?? [],
        // ⚠️ LOT 4 (MCP) — TEST d'un serveur MCP déclaré (`initialize` +
        // `tools/list`), À LA DEMANDE : il crée son PROPRE client à partir de
        // l'URL déclarée et du jeton du coffre. Il ne lit ni ne modifie la
        // découverte du démarrage (aucun outil n'est ajouté à chaud) et ne
        // renvoie JAMAIS le jeton : seul le résultat du sondage remonte.
        testerMcp: ({ botId, nom, url }) =>
          testerServeurMcp({
            botId,
            serveur: { nom, url },
            lireJeton: (nomSecret) => secretStore?.lookup(nomSecret),
            logger,
          }),
        // ⚠️ PERSONNALITÉ EFFECTIVE d'un bot (lecture seule) : le texte RÉELLEMENT
        // composé, avec sa provenance. Sans elle, la page d'un bot ne pouvait que
        // montrer le défaut LIVRÉ — l'utilisateur en concluait que sa personnalité
        // avait disparu (régression du 2026-11-14).
        personnaliteEffective: (botId: string) => {
          const cible = botId === "" ? config.botId : botId;
          const outilsBot = outilsBotsParId?.get(cible);
          const resolu = resoudrePersonnaliteBot({
            botId: cible,
            config: configsBots.get(cible) ?? config,
            // Mêmes candidats que la composition du prompt : fichier DU BOT puis
            // fichier HISTORIQUE d'instance. On lit des CHEMINS (un store peut
            // appartenir à un autre fichier), donc aucun contenu inventé.
            fichiers: candidatsPersonnalite(
              outilsBot !== undefined
                ? { portee: "bot", chemin: outilsBot.chemins.personalityPath }
                : undefined,
              { portee: "instance", chemin: personalityStore.filePath },
            ),
          });
          return {
            texte: resolu.texte,
            chars: Array.from(resolu.texte).length,
            provenance: resolu.provenance,
            chemin: resolu.fichier,
          };
        },
        // Mot de passe d'INSTANCE : section dédiée de /config (définir / changer).
        ...(instancePassword ? { password: instancePassword } : {}),
        // Retirer le mot de passe est REFUSÉ tant qu'un agent sensible existe.
        sensitiveAgentCount: () =>
          agentsDeps
            ? agentsDeps.store.list().filter((record) => record.sensitive === true && !record.revoked)
                .length
            : 0,
        onSecretSeen: rememberSecretValue,
        // BOTS (lot 35b, sous-lot 1b-3) : `GET /api/bots` et
        // `/api/bots/<id>/config`. Le registre lu au démarrage dit QUELS bots
        // existent (`null` en mode mono-bot historique ⇒ « yuki » seul).
        // ⚠️ LOT 35e : les mêmes routes servent l'ADMINISTRATION (créer,
        // cloner, supprimer) — `stateDir` est le volume `state` et le registre
        // en mémoire est REMPLACÉ après chaque écriture (deps mutables).
        // AGENTS ↔ BOTS (lot 35g) : la suppression d'un bot le RETIRE de la
        // liste `bots` de chaque agent (les agents, eux, restent configurés).
        // ⚠️ Le compteur renvoyé est journalisé `bot.agents.detached` par
        // `supprimerBot` ; un échec n'annule PAS la suppression.
        // ⚠️ LOT 35j : c'est LE MÊME objet `botsAdmin` que celui lu par
        // `SourcesParBot` (`registre`) — un bot créé, renommé ou supprimé est donc
        // pris en compte par les webhooks et le balayeur sans redémarrage.
        bots: botsAdmin,
      },
      personality: { store: personalityStore, logger },
      // CONSIGNES DURABLES, PAR BOT : `GET/PUT /api/bots/<id>/consignes`. Le
      // port est construit avec le chemin du bot demandé ; un identifiant
      // inconnu rend `undefined` (404), jamais le fichier d'un autre.
      consignes: {
        logger,
        pourBot: (botId: string) => {
          const outilsBot = outilsBotsParId?.get(botId);
          if (outilsBot === undefined) return undefined;
          return {
            port: portConsignes({
              botId,
              chemin: outilsBot.chemins.consignesPath,
              logger,
            }),
            nom: nomDuBot(botId),
          };
        },
      },
      rules: {
        // ⚠️ Le port d'administration écrit LE FICHIER LU (mêmes candidats que
        // l'injection). Sans lui, l'interface enregistrait dans un fichier que
        // plus personne ne lisait après la migration multi-bot.
        store:
          reglesAdminEffectives ??
          new ReglesAdminEffectives({ instancePath: rulesStore.filePath, logger }),
        logger,
      },
      // SOURCES : API générique de réveil (`POST /api/sources/<nom>/messages`)
      // + boîte « Notifications ». Mêmes garde-fous que `/api/config` pour les
      // écritures d'administration ; le jeton de chaque source authentifie les
      // messages poussés par les programmes extérieurs.
      sources: {
        service: sourcesService,
        logger,
        journal: declencheursJournal,
        // PRÉ-AUTORISATIONS (lot 4/4) : registre persisté + annuaire des agents,
        // pour que la page de gestion propose une MACHINE précise (jamais un
        // champ libre où l'on taperait un identifiant au hasard).
        preAutorisations: preAutorisationsStore,
        // ENVOIS PROGRAMMÉS (lot 28) : la page de gestion les AFFICHE et les ANNULE.
        // ⚠️ Une liste invisible serait une bombe à retardement : c'est cette route qui
        // rend la fonction utilisable par une personne, pas seulement par le modèle.
        envois: envoisProgrammes,
        ...(agentStoreRef ? { agents: agentStoreRef } : {}),
        // ⚠️ LOT 35j — RÉCEPTION PAR LE JETON : `POST /api/sources/<nom>/messages`
        // ne réveille plus « le premier bot portant ce nom », mais le bot
        // PROPRIÉTAIRE du jeton (`SourcesParBot.resoudreJeton`). C'est le seul
        // endroit qui décide quel bot travaille.
        reception: sourcesParBot,
        // ⚠️ LOT 35j — DÉCLENCHEURS PAR BOT : la page `/bots?b=<id>#declencheurs`
        // vise le bot affiché (`?bot=<id>`). Un identifiant inconnu est un refus
        // 404 qui le nomme (jamais un repli silencieux sur le bot actif).
        pourBot: (botId: string) => sourcesParBot.depsPourBot(botId),
        // Bots connus : valide `?bot=` et permet à la page de NOMMER le bot concerné.
        bots: { lister: () => sourcesParBot.bots() },
      },
      // DISCUSSIONS : `GET /api/chat/status` (lecture GARDÉE par l'en-tête
      // `X-Yuki-Config: 1`) — mode, état de la plateforme, état Mattermost, motif de
      // refus de création ; plus l'URL du serveur, le JETON (écriture seule, une fois) et
      // le mode de réponse PAR CANAL. ⚠️ Jamais un jeton en réponse.
      chat: {
        service: chatService,
        mattermost: mattermostPort,
        discord: discordPort,
        logger,
        // ⚠️ LOT 45 — les réglages d'un canal (`PATCH /api/chat/conversations/<id>`)
        // vont dans le MIROIR DU BOT AFFICHÉ (corps `bot`), jamais dans celui du bot
        // courant : un réglage écrit chez un autre bot ne s'applique à rien.
        reglagesCanalDeBot,
        // ⚠️ RETOMBÉE LEGACY après suppression d'un miroir : `chat.mode` est un
        // réglage PROPRE AU BOT ACTIF (`scope: "bot"`, `apply: hot`) — il s'écrit
        // donc dans l'overlay du bot actif, jamais dans `config.json` d'instance.
        saveMode: (mode: string) => {
          config.update({ "chat.mode": mode }, { portee: "bot" });
        },
      },
      // Administration de la mémoire (archivage récupérable) : disponible
      // uniquement quand le service mémoire existe (porte passée).
      ...(memoryService
        ? {
            memory: {
              admin: memoryService,
              logger,
              ...(consolidationHebdo ? { consolidation: consolidationHebdo } : {}),
              // ⚠️ Mémoire PAR BOT (`/api/bots/<id>/memory…`) : un bot inconnu
              // est un 404 nommé, jamais un repli sur la mémoire de la pile.
              ...(portMemoireBot ? { pourBot: portMemoireBot } : {}),
            },
          }
        : {}),
      // Administration de l'archive « vie antérieure » : INTERFACE uniquement.
      // RÉUTILISE le HeritageStore de LECTURE SEULE (l'outil du modèle reste
      // inchangé) ; disponible quand l'archive a été mise en place (porte passée).
      ...(heritageStore
        ? { heritage: { admin: new HeritageAdminService(heritageStore, { logger }), logger } }
        : {}),
      // Captures de pages web : servies MÊME ORIGINE (`/captures/<id>.<ext>`).
      ...(librarianShots ? { captures: { store: librarianShots, logger } } : {}),
      // FICHIERS échangés : dépôt (`POST /api/files`), liste, suppression et
      // SERVICE same-origin (`/fichiers/<id>.<ext>`). Disponible même en mode
      // dégradé : stocker et télécharger ne demande aucun modèle.
      files: { service: filesService, logger },
      // AVATAR : image PERSISTANTE servie same-origin (`/avatar`), API
      // (`/api/avatar`) et favicon (`/favicon.ico`). Hors du magasin de fichiers.
      avatar: { store: avatarStore, logger },
      // IMAGES générées : import des workflows, bouton de test et SERVICE
      // same-origin (`/images/<id>.<ext>`). Disponible même en mode dégradé :
      // importer un workflow et tester le serveur ne demande aucun modèle.
      images: {
        workflows: comfyWorkflows,
        images: comfyImages,
        // Le bouton « Tester la connexion » vérifie les valeurs SAISIES (pas
        // encore enregistrées) quand l'UI les fournit ; sinon la configuration.
        clientFor: (override) =>
          new ComfyClient({
            config: () => ({
              baseUrl: override.baseUrl ?? config.getString("images.baseUrl"),
              apiKey: override.apiKey ?? config.getString("images.apiKey"),
            }),
            logger,
            requestTimeoutMs: 8_000,
          }),
        logger,
      },
      voices: voicesDeps,
      tts: ttsDeps,
      ...(agentsDeps ? { agents: agentsDeps } : {}),
      ...(secretStore
        ? { secrets: { store: secretStore, logger, plateformes: plateformesAChaud } }
        : {}),
      ...(pushDeps ? { push: pushDeps } : {}),
      admin: {
        logger,
        requestShutdown: () => triggerShutdown?.(RESTART_REASON),
        // Refuse le redémarrage tant qu'un téléchargement est actif (le process
        // serait tué sans explication). Aucun téléchargement actif ⇒ inchangé.
        downloads: {
          hasActive: () => ttsDownloads.hasActive(),
          activeId: () => ttsDownloads.activeId(),
        },
      },
    },
    transport,
  );

  triggerShutdown = installGracefulShutdown(server, logger, {
    beforeClose: async () => {
      stopAgentsCertReload?.();
      stopAgentsCertReload = undefined;
      // Verrou des agents sensibles : plus aucun balayage après l'arrêt.
      stopLockSweep?.();
      stopLockSweep = undefined;
      // Rétention des fichiers : plus aucun balayage après l'arrêt.
      if (filesPurgeTimer) clearInterval(filesPurgeTimer);
      filesPurgeTimer = undefined;
      // MOTEUR HORLOGE : plus aucun passage planifié, et les tours en vol sont
      // abandonnés (l'état reste persisté dans `sources.json`).
      declencheursBalayeur?.stop();
      declencheursBalayeur = undefined;
      stopLlmHotReload?.();
      stopLlmHotReload = undefined;
      stopTimeZoneReload?.();
      stopTimeZoneReload = undefined;
      stopPushTriggers?.();
      stopPushTriggers = undefined;
      // DISCUSSIONS : plus aucune reconnexion ni rattrapage après l'arrêt (aucune
      // écriture tardive dans le miroir, aucune socket orpheline).
      await mattermost.disconnect();
      await discord.disconnect();
      // ⚠️ LOT 36 (L10) : les connexions des AUTRES bots (leurs jetons, leurs
      // sockets) s'arrêtent ici aussi — sinon des sockets orphelines survivraient
      // au gateway et continueraient d'ingérer dans leurs miroirs.
      await adaptateursChat?.deconnecterTout({ sansPile: true });
      // SOURCES : plus aucun suivi de run après l'arrêt (aucune écriture tardive
      // dans la boîte de notifications).
      // ⚠️ LOT 35j : les piles des AUTRES bots sont fermées ici aussi (aucun
      // suivi de run orphelin après l'arrêt).
      sourcesService.detach();
      sourcesParBot.fermer();
      if (agentsServer) await closeAgentsServer(agentsServer);
      await transport?.close();
      await host?.stop();
      // ⚠️ LOT 36 (L3-d) : les hosts des AUTRES bots s'arrêtent ici (le bot du run
      // vient d'être arrêté ci-dessus : un seul `stop` par host).
      await hostsBots?.arreter();
      hostsBots = undefined;
      // ⚠️ LOT 36 (L7) : relevé de mémoire FINAL (avant de lâcher les workers) —
      // c'est la mesure qui dit ce que l'instance a réellement tenu.
      workersLourds?.journaliserRss();
      workersLourds = undefined;
      // ⚠️ LOT 36 (L8) : plus aucun pilotage de bot après l'arrêt (l'état
      // d'exécution n'a plus de sens : les hosts sont détruits).
      executionBots = undefined;
      if (memoryService) {
        await memoryService.drain();
        memoryService.close();
        memoryService = undefined;
      }
      // ⚠️ LOT 35i : plus aucune passe de consolidation en vol, puis fermeture des
      // index ouverts pour les autres bots (aucune écriture tardive).
      await consolidationBots?.drain();
      consolidationBots = undefined;
      fabriqueMemoireBots?.fermerTout();
      fabriqueMemoireBots = undefined;
      conversationArchive?.close();
      conversationArchive = undefined;
    },
  });

  const address = await startServer(server, env.gatewayHost, env.gatewayPort);
  logger.info("gateway.listening", {
    host: address.address,
    port: address.port,
    resolvedProfile: gate.report.resolvedProfile,
    mode: gate.report.mode,
    resolution: gate.report.resolution,
    pi: piStatus,
    light: availabilityAtStart.light.status,
    heavy: availabilityAtStart.heavy.status,
  });

  // DISCUSSIONS (lot 18, lot 2) — la SYNCHRONISATION démarre dès que la plateforme est
  // CONFIGURÉE (URL du serveur + jeton du bot dans le coffre), et cela INDÉPENDAMMENT
  // de l'interrupteur de la plateforme (`chat.<plateforme>.enabled`). Un échec est
  // journalisé ET remonté par le statut ; il ne bloque jamais le démarrage du gateway.
  /**
   * ⚠️ LOT 36 (L10) : la condition de connexion du bot du run passe par la
   * RÉSOLUTION des jetons (nom par bot, plus l'ancien nom historique). Le
   * comportement d'une installation existante est identique : son jeton
   * `YUKI_CHAT_MATTERMOST` est résolu pour `yuki`.
   */
  const jetonPile = jetonsChat.jetons.get(botDuRun);
  /**
   * ⚠️ LOT 46 — LA CONDITION EST L'URL **EFFECTIVE** DU BOT, pas seulement
   * l'ancien `chat-mirror.json` → `baseUrl`. Un bot dont l'adresse vient de SA
   * clé (`chat.mattermost.url`, panneau « Plateformes ») est configuré : sans
   * ceci, il ne se connectait jamais au démarrage (la clé par bot n'y était pas
   * lue), alors que son adaptateur, lui, la lisait. C'est le même câblage qui
   * répond : une seule vérité, donc aucun « configuré ici, pas là ».
   */
  if (cablageMattermostPile.configuree() && jetonPile?.has("mattermost") === true) {
    void mattermost.connect().catch((error: unknown) => {
      logger.warn("chat.mattermost.connect_failed", { error: messageOf(error) });
    });
  }

  // DISCORD (lot 21) — même règle : la synchronisation démarre dès que le JETON est au
  // coffre, indépendamment du mode affiché. ⚠️ Aucune condition sur `guildId` : vide
  // signifie « tous les serveurs du bot » (voir `DiscordAdapterDeps.guildId`).
  if (jetonPile?.has("discord") === true) {
    void discord.connect().catch((error: unknown) => {
      logger.warn("chat.discord.connect_failed", { error: messageOf(error) });
    });
  }

  // ⚠️ LOT 36 (L10) : les plateformes des AUTRES bots se connectent avec LEURS
  // jetons. Un échec est journalisé par paire et n'empêche pas les autres (le
  // gateway humain reste debout).
  //
  // ⚠️ LOT 43 : le BILAN n'est plus jeté. Jusqu'ici `connecterTout` était appelé
  // en « fire and forget » : un bot dont le jeton existe et dont la plateforme est
  // activée pouvait rester HORS LIGNE sans qu'aucune trace agrégée ne le dise
  // (seul un `warn` par paire, noyé dans le journal). On nomme donc les paires en
  // échec ET les paires qui n'ont même pas d'adaptateur.
  void adaptateursChat
    .connecterTout({ sansPile: true })
    .then((bilanChat) => {
      if (bilanChat.echecs.length > 0) {
        logger.error("chat.adaptateurs.echecs", {
          echecs: bilanChat.echecs
            .map((echec) => `${echec.cle} : ${echec.error}`)
            .join(" | "),
        });
      }
    })
    .catch((error: unknown) => {
      logger.warn("chat.adaptateurs.connect_failed", { error: messageOf(error) });
    });

  // Port machines (Lot 4) : écoute LAN mTLS. Un échec d'écoute est journalisé
  // mais NE fait PAS tomber le gateway humain.
  if (agentsServer) {
    try {
      const agentsAddress = await startAgentsServer(agentsServer, agentsBindHost, agentsPort);
      logger.info("agents.listening", {
        host: agentsAddress.address,
        port: agentsAddress.port,
      });
    } catch (error) {
      logger.error("agents.listen.failed", {
        host: agentsBindHost,
        port: agentsPort,
        error: messageOf(error),
      });
    }
  }
}

main().catch((error: unknown) => {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`Yuki gateway — erreur fatale : ${message}\n`);
  process.exitCode = 1;
});
