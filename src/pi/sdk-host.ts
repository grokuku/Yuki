/**
 * Implémentation v1 de `PiHost`, in-process sur le SDK Pi embarqué.
 *
 * ⚠️ SEUL fichier racine de `src/` autorisé à importer `@earendil-works/...`
 * (avec `src/pi/sdk/**`). Un test de frontière échoue sinon.
 *
 * Le host encapsule le SDK : aucun objet ni type du SDK ne franchit cette
 * frontière. Tout sort par des événements sérialisables ou des méthodes
 * asynchrones renvoyant du JSON.
 *
 * Lot 2 : la politique d'outils et les outils custom sont INJECTÉS (plus de
 * `noTools: "all"`), le runtime de modèles est partagé, et les événements de
 * délégation sont relayés sur le bus de la façade.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionRuntime,
  type InlineExtension,
  type SessionEntry,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  isSyntheticOrigin,
  isSyntheticUserText,
  ORIGIN_RECAP,
  SYNTHETIC_USER_PREFIXES,
} from "./synthetic.js";
import { parseRecapPrompt } from "../recap/prompt.js";

import {
  applyPiEnvironment,
  ensurePiLayout,
  resolvePiPaths,
  seedSettingsFile,
  writeModelsFile,
  type PiPaths,
} from "./config.js";
import {
  channelForAssistantEvent,
  clipToolText,
  contentTextFromMessage,
  deltaText,
  errorTextFromMessage,
  finishReasonForMessage,
  messageTimestamp,
  RUN_ACK_CUSTOM_TYPE,
  RUN_METRICS_CUSTOM_TYPE,
  sanitizeErrorText,
  transcriptFromEntries,
  unstreamedContentSuffix,
  usageFromMessage,
  type RawAgentMessage,
  type RawAssistantMessageEvent,
} from "./events.js";
import { describeModelError, PiHostError, toPiHostError } from "./errors.js";
import { buildStoredUserText, stripTimestampPrefix } from "./timestamp.js";
import type { PiHost } from "./host.js";
import { PHASE, RunInstrumentation, type RunSummary, type RunTtsMetrics } from "./instrumentation.js";
import {
  ACK_MAX_CHARS,
  ackFallbackText,
  ackShapedText,
  firstAckToolCall,
} from "./ack.js";
import { createDelegateTools, createRunContextTracker } from "./sdk/delegate-tools.js";
import {
  createDelegationExtensionFactory,
  type PendingJobEntry,
} from "./sdk/delegation-extension.js";
import {
  createAgentDirectoryTools,
  createExecutionTools,
  createScreenshotTool,
  createSecretRequestTool,
  createSecretTools,
} from "./sdk/execution-tools.js";
import {
  getSharedModelRuntime,
  refreshSharedModelRuntime,
  resolveSdkModel,
  resolveSdkThinking,
  sdkModelSupportsImages,
  type SdkModel,
} from "./sdk/model-runtime.js";
import { createLightRuntime } from "./sdk/session-factory.js";
import { createAgentRosterExtensionFactory } from "./sdk/agent-roster-extension.js";
import { createMemoryExtensionFactory } from "./sdk/memory-extension.js";
import { createReactionsExtensionFactory } from "./sdk/reactions-extension.js";
import { createRulesExtensionFactory } from "./sdk/rules-extension.js";
import { createConsignesExtensionFactory } from "./sdk/consignes-extension.js";
import { createPromptDuTourExtensionFactory } from "./sdk/prompt-du-tour-extension.js";
import { createConsignesTools } from "./sdk/consignes-tools.js";
import { createMcpTools } from "./sdk/mcp-tools.js";
import { createAgentMcpTools } from "./sdk/mcp-agent-tools.js";
import { createHeritageExtensionFactory } from "./sdk/heritage-extension.js";
import { createHeritageTools } from "./sdk/heritage-tools.js";
import { createConversationArchiveTools } from "./sdk/conversation-archive-tools.js";
import type {
  ArchivedConversation,
  ArchivedMessage,
} from "../memory/conversation-archive.js";
import { createLibrarianTools } from "./sdk/librarian-tools.js";
import { createSendFileTools } from "./sdk/send-file-tool.js";
import {
  createSendMessageTools,
  type MessageSendOutcome,
} from "./sdk/send-message-tool.js";
import {
  createScheduledSendTools,
  sessionIdFromContext as sessionIdOfContext,
} from "./sdk/scheduled-send-tool.js";
import { createPlanifierTacheTools } from "./sdk/planifier-tache-tool.js";
import { createImageTools } from "./sdk/image-tools.js";
import { createImageStylesExtensionFactory } from "./sdk/image-styles-extension.js";
import { createImageBudgetExtensionFactory } from "./sdk/image-budget-extension.js";
import { createAckExtensionFactory } from "./sdk/ack-extension.js";
import { stripFilesBlock } from "../files/frame.js";
import { stripSourcesBlock } from "../sources/frame.js";
import type {
  ApplyLlmConfigOptions,
  CompactOptions,
  CompactOutcome,
  PiEvent,
  PiEventListener,
  PiHostOptions,
  PiSessionStateName,
  PiThinkingLevel,
  PiUsage,
  RunFinishReason,
  RunHandle,
  RunMetrics,
  SendOptions,
  SessionInfo,
  SessionJobInfo,
  SessionState,
  TranscriptEntry,
} from "./types.js";

/** Bornes de sérialisation de l'abort derrière l'envoi en vol. */
const ABORT_SERIALIZE_TIMEOUT_MS = 2_000;

/**
 * Sous-dossier de MISE DE CÔTÉ d'une conversation supprimée. `SessionManager.list`
 * et `findMostRecentSession` font un `readdir` NON récursif : ce dossier est donc
 * invisible à la liste ET jamais repris au démarrage — un fil écarté ne peut pas
 * réapparaître, et reste récupérable à la main (chemin horodaté).
 */
const ASIDE_DIR = "conversations-supprimees";

/** Plafond de `listSessions()` : les N sessions les plus récentes suffisent à l'UI. */
const MAX_SESSIONS = 50;

/**
 * Nombre minimal de messages pour qu'une compaction forcée ait un sens : sans au
 * moins un échange, il n'y a RIEN à résumer. On le refuse AVANT toute passe de
 * mémoire (message clair plutôt qu'un succès vide).
 */
const COMPACT_MIN_MESSAGES = 2;

/** Longueur maximale d'un titre dérivé des premiers mots du premier message. */
const MAX_TITLE_CHARS = 60;

/** Repli d'affichage quand aucune conversation n'a de titre exploitable. */
const UNTITLED = "Conversation sans titre";

/** Sentinelle du SDK pour un fil sans message (anglais) : jamais affichée telle quelle. */
const NO_MESSAGES = "(no messages)";

/**
 * Titre d'affichage PRÊT À L'EMPLOI (jamais vide, jamais « (no messages) ») :
 * nom natif explicite, sinon les premiers mots du premier message utilisateur,
 * sinon « Conversation sans titre ».
 */
function titleFrom(name: string | undefined, firstMessage: string | undefined): string {
  const explicit = name?.replace(/\s+/g, " ").trim();
  if (explicit) return explicit;
  const first = firstMessage?.replace(/\s+/g, " ").trim();
  if (first && first !== NO_MESSAGES) {
    return first.length <= MAX_TITLE_CHARS
      ? first
      : `${first.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
  }
  return UNTITLED;
}

/** Horodatage sûr pour un nom de dossier (`:` et `.` remplacés). */
function timestampSlug(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

interface RunItem {
  runId: string;
  /** Texte AFFICHÉ (transcript de l'UI) : sans le préfixe d'horodatage. */
  text: string;
  /** Texte réellement TRANSMIS au SDK (donc STOCKÉ) : horodaté pour un message utilisateur. */
  storedText: string;
  /** Instant de l'envoi (ms Unix) — horodate l'entrée de transcript. */
  sentAt: number;
  /**
   * IMAGES jointes à ce message (base64 + type MIME). Transmises au SDK à
   * CHAQUE tour du run : `prompt(…, { images })` pour un tour, `steer(…, images)`
   * pour une injection dans un run en cours. Absent ⇒ message texte seul.
   *
   * ⚠️ Jamais renseigné pour un message SYNTHÉTIQUE : la file d'attente (`send`)
   * ne porte donc jamais d'image, et on ne l'élargit pas.
   */
  images?: readonly { data: string; mimeType: string }[];
  origin?: string;
  jobId?: string;
  instrumentation: RunInstrumentation;
  abortController: AbortController;
  abortRequested: boolean;
  agentStarted: boolean;
  emittedRunStarted: boolean;
  sawError: boolean;
  sawAbort: boolean;
  /**
   * Un ACCUSÉ DE RÉCEPTION est déjà parti pour ce run (une seule ligne par run :
   * deux outils longs dans le même tour ne produisent pas deux accusés).
   */
  acked?: boolean;
  /**
   * ⚠️ FINESSE DE L'ACCUSÉ — le début du message assistant EN COURS est RETENU
   * au lieu d'être émis comme contenu. Motif : l'accusé est le PREMIER TEXTE du
   * tour (écrit par le modèle), mais il n'est un accusé que SI une action longue
   * démarre dans le même message. Tant qu'on ne le sait pas, rien ne part :
   *  - s'il s'avère que c'est un accusé, il est émis dans une trame `ack` (donc
   *    JAMAIS un `delta` de contenu : ni prononcé par la TTS, ni dans le texte
   *    du message, ni dans la mémoire) ;
   *  - sinon il est relâché tel quel comme contenu ordinaire.
   * `true` = on retient ; remis à `false` dès qu'une décision est prise (ou que
   * le texte dépasse la borne, voir `ackHoldMustRelease`).
   */
  ackHolding?: boolean;
  /** Texte du message assistant en cours RETENU (candidat accusé). */
  ackCandidate?: string;
  /**
   * Du CONTENU (corps de réponse) a déjà été émis dans ce run. Si oui, aucune
   * action ne produit d'accusé : elle a déjà parlé (pas de doublon).
   */
  saidContent?: boolean;
  /**
   * ORIGINE de l'accusé du run : `model` (le modèle a écrit la phrase) ou
   * `fallback` (il est allé droit à l'outil, le repli en dur a parlé). Sert à
   * MESURER le taux de repli — s'il est élevé, c'est la consigne du prompt qu'il
   * faut renforcer, pas le repli qu'il faut multiplier.
   */
  ackSource?: "model" | "fallback";
  /**
   * ACCUSÉ DE RÉCEPTION de ce run, tel qu'il a été ÉMIS (`{ tool, text }`).
   *
   * ⚠️ Mémorisé sur le run pour être versé au transcript comme un MESSAGE À PART
   * ENTIÈRE (`TranscriptEntry` d'`ack` seul) et PERSISTÉ à part (`yuki.run_ack`) :
   * sans cela, l'accusé ne serait qu'une trame éphémère et disparaîtrait au
   * rechargement, en laissant une bulle de réponse VIDE dans le fil.
   */
  ack?: { tool: string; text: string };
  /**
   * Entrée de transcript de l'ACCUSÉ (bulle qui n'a que lui), poussée dès que la
   * décision est prise : c'est elle qui occupe SA PROPRE place dans le fil, AVANT
   * l'image ou le texte final que le run produira ensuite.
   */
  ackEntry?: TranscriptEntry;
  /**
   * Le message utilisateur a DÉJÀ été versé au transcript (cas d'un message
   * livré en `steer` à un run en cours). Évite une double bulle si le message
   * doit finalement repasser par un tour normal (repli).
   */
  transcriptPushed?: boolean;
  /** Message d'erreur AFFICHABLE (français, mappé) pour l'UI. */
  errorMessage?: string;
  /** Cause BRUTE du fournisseur (assainie, sans secret) pour les journaux. */
  rawError?: string;
  usage?: PiUsage;
  /**
   * Dernière entrée de transcript ASSISTANT produite par ce run (contenu non
   * vide). Sert à rattacher les statistiques d'exécution (`run_metrics`) à
   * l'entrée de session réellement persistée dont elle est le miroir. Reste
   * `undefined` quand le run n'a rien produit d'affichable (erreur, abandon,
   * réponse vide) ⇒ aucune métrique n'est écrite (jamais d'entrée orpheline).
   *
   * ⚠️ Un MÊME run peut produire PLUSIEURS messages assistant (suite après un
   * steer UTILISATEUR, tour d'outil). Le client ne crée qu'UN SEUL bloc par run
   * (le flux n'expose aucune frontière de message) : `assistantEntry` est donc
   * FUSIONNÉE (texte concaténé) pour que le snapshot et le rechargement
   * racontent la MÊME chose que le direct. `lastAssistantText`, lui, porte le
   * texte du DERNIER message persisté par le SDK (contrôle d'intégrité de
   * `persistRunMetrics`).
   */
  assistantEntry?: TranscriptEntry;
  /** Texte du DERNIER message assistant persisté par le SDK au titre de ce run. */
  lastAssistantText?: string;
  resolveStart?: () => void;
  startPromise: Promise<void>;
}

interface SessionRecord {
  sessionId: string;
  /**
   * Runtime PROPRE à cette conversation (E0). Chaque session vivante possède
   * SON `AgentSessionRuntime` (donc ses services et ses extensions inline) :
   * c'est ce qui permet à plusieurs conversations d'avoir un run EN VOL
   * simultanément sans qu'aucune ne soit tuée au changement de focus.
   */
  runtime: AgentSessionRuntime;
  session: AgentSession;
  unsubscribe: () => void;
  state: PiSessionStateName;
  activeRunId?: string;
  transcript: TranscriptEntry[];
  partial: string;
  listeners: Set<PiEventListener>;
  queue: RunItem[];
  currentRun?: RunItem;
  /**
   * ⚠️ FILET « PAS DE STEER ORPHELIN » (parité Pi-Web) : messages UTILISATEUR
   * livrés en `steer` à un run EN COURS et pas encore connus comme consommés.
   * À la fin du run, ceux encore présents dans la file du SDK sont REJOUÉS
   * immédiatement comme un tour neuf (jamais attendre le rapport d'un job).
   */
  pendingUserSteers: RunItem[];
  /**
   * Nombre de REPLIS d'accusé déjà utilisés dans cette conversation. Index de
   * ROTATION des variations (déterministe : voir `ACK_FALLBACK_TEXTS`) — deux
   * replis consécutifs du même fil ne disent donc jamais la même phrase.
   */
  ackFallbacks: number;
}

function newRunId(): string {
  return randomUUID();
}

/**
 * Retire du MIROIR du transcript tout ce qui suit le dernier message UTILISATEUR,
 * ce dernier compris.
 *
 * ⚠️ Utilisé par la RELANCE, APRÈS le retour en arrière de la session : le miroir
 * doit raconter la MÊME chose que la branche du SDK (le tour raté n'existe plus),
 * sinon un snapshot ou un rechargement afficherait deux fois le message relancé.
 * Le tour rejoué réécrit l'entrée utilisateur immédiatement après.
 */
function dropTrailingUserTurn(record: SessionRecord): void {
  for (let index = record.transcript.length - 1; index >= 0; index -= 1) {
    if (record.transcript[index]?.role === "user") {
      record.transcript.splice(index, record.transcript.length - index);
      return;
    }
  }
}

/**
 * REMONTE la feuille de la session d'UN CRAN, juste AVANT l'entrée `entryId`.
 *
 * ⚠️ POURQUOI CE CHEMIN EXISTE : `navigateTree(targetId)` est un NO-OP quand
 * `targetId` est DÉJÀ la feuille (`agent-session.js`, retour anticipé :
 * `{cancelled:false}` sans déplacer la feuille ni reconstruire l'agent). Or
 * c'est EXACTEMENT la situation d'un tour REJETÉ : le SDK persiste le message
 * utilisateur (`message_start`/`message_end`) AVANT la boucle d'outils, donc un
 * échec sans aucune réponse assistant laisse la feuille SUR le message
 * utilisateur. La relance rejouait alors le prompt comme ENFANT de ce même
 * message : DEUX entrées `user` pour un seul message envoyé (visibles à la
 * reconnexion), alors que le miroir n'en montrait qu'une.
 *
 * Le remède reproduit EXACTEMENT ce que fait `navigateTree` pour un message
 * utilisateur (feuille = son `parentId`, puis reconstruction de l'état de
 * l'agent depuis la branche), avec l'API PUBLIQUE de la session — pas d'accès à
 * un état interne du SDK.
 *
 * @returns le nouvel identifiant de feuille (`null` = avant tout message)
 */
function rewindLeafBeforeEntry(
  session: AgentSession,
  entryId: string,
  context: { sessionId: string },
): string | null {
  const manager = session.sessionManager;
  const entry = manager.getEntry(entryId);
  if (!entry) {
    throw new PiHostError(
      "PI_SESSION_ERROR",
      "Le message à relancer n'existe plus dans la session : rien n'a été rejoué.",
      context,
    );
  }
  const parentId = entry.parentId ?? null;
  if (parentId === null) manager.resetLeaf();
  else manager.branch(parentId);
  // ⚠️ MÊME reconstruction que `navigateTree` : sans elle, l'état de l'agent
  // garderait le message rejeté en contexte et le prompt rejoué s'ajouterait
  // DERRIÈRE lui (le modèle verrait deux fois le message).
  session.agent.state.messages = manager.buildSessionContext().messages;
  return parentId;
}

/**
 * Nombre de messages UTILISATEUR de la BRANCHE active d'une session.
 *
 * ⚠️ Les prompts SYNTHÉTIQUES (report de job, récapitulatif, résultat de
 * commande) sont EXCLUS : ils sont dans la branche mais jamais dans le miroir du
 * transcript (aucune bulle utilisateur), les compter fausserait la comparaison.
 */
function countBranchUserMessages(branch: readonly SessionEntry[]): number {
  let count = 0;
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message as RawAgentMessage | undefined;
    if (!message || message.role !== "user") continue;
    if (isSyntheticUserText(contentTextFromMessage(message))) continue;
    count += 1;
  }
  return count;
}

/**
 * Cause BRUTE d'une erreur, assainie (jamais de clé/token) et non vide, ou
 * `undefined`. Utilisée pour journaliser le motif réel d'un rejet de prompt.
 */
function sanitizedCause(error: unknown): string | undefined {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : undefined;
  if (raw === undefined) return undefined;
  const sanitized = sanitizeErrorText(raw).trim();
  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Projette les images d'un run sur la forme `ImageContent` du SDK
 * (`{ type: "image", data, mimeType }` — même forme que `src/pi/sdk/image-tools.ts`).
 *
 * ⚠️ `undefined` quand il n'y en a aucune : les options du prompt restent alors
 * EXACTEMENT ce qu'elles étaient (aucun changement pour un message texte).
 */
function sdkImages(
  images: readonly { data: string; mimeType: string }[] | undefined,
): Array<{ type: "image"; data: string; mimeType: string }> | undefined {
  if (images === undefined || images.length === 0) return undefined;
  return images.map((image) => ({
    type: "image" as const,
    data: image.data,
    mimeType: image.mimeType,
  }));
}

/**
 * Images PORTÉES par un message persisté (parties `image` de son contenu).
 *
 * ⚠️ Sert à la RELANCE : rejouer un message sans ses images ferait répondre le
 * modèle à un message différent de celui que l'utilisateur avait envoyé. Aucune
 * image inventée : on reprend les parties réellement stockées.
 *
 * @returns `undefined` quand le message n'en porte aucune (aucune option posée)
 */
function imagesOfMessage(
  message: RawAgentMessage,
): Array<{ data: string; mimeType: string }> | undefined {
  const content = message.content;
  if (!Array.isArray(content)) return undefined;
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "image") continue;
    if (typeof record.data !== "string" || record.data === "") continue;
    if (typeof record.mimeType !== "string" || record.mimeType === "") continue;
    images.push({ data: record.data, mimeType: record.mimeType });
  }
  return images.length > 0 ? images : undefined;
}

function makeRunItem(
  runId: string,
  text: string,
  sessionId: string,
  logger: PiHostOptions["logger"],
  emit: (event: PiEvent) => void,
  opts: SendOptions,
): RunItem {
  let resolveStart: (() => void) | undefined;
  const startPromise = new Promise<void>((resolve) => {
    resolveStart = resolve;
  });
  // Horodatage du message UTILISATEUR : posé AVANT stockage (le préfixe part
  // dans le prompt transmis au SDK, donc dans le JSONL de session et dans la
  // mémoire qui en dérive). Un prompt SYNTHÉTIQUE (report de job) n'est jamais
  // horodaté : ce n'est pas un message de l'utilisateur.
  const sentAt = Date.now();
  const storedText = buildStoredUserText(text, {
    at: new Date(sentAt),
    ...(opts.timezone !== undefined ? { timeZone: opts.timezone } : {}),
    ...(isSyntheticOrigin(opts.origin) ? { synthetic: true } : {}),
  });
  // ⚠️ Un message SYNTHÉTIQUE ne porte jamais d'image : il peut être MIS EN FILE
  // (`record.queue`) et rejoué plus tard ; le chemin en file reste texte seul.
  const images =
    !isSyntheticOrigin(opts.origin) && opts.images !== undefined && opts.images.length > 0
      ? opts.images
      : undefined;
  return {
    runId,
    text,
    storedText,
    sentAt,
    ...(images !== undefined ? { images } : {}),
    ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
    ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    abortController: new AbortController(),
    abortRequested: false,
    agentStarted: false,
    emittedRunStarted: false,
    sawError: false,
    sawAbort: false,
    startPromise,
    resolveStart,
    instrumentation: new RunInstrumentation({
      runId,
      sessionId,
      t0: Date.now(),
      emit,
      logger,
    }),
  };
}

/**
 * Construit la liste ORDONNÉE des extensions INLINE injectées à chaque tour.
 *
 * L'ORDRE est le contrat : **prompt du tour → consignes durables du bot → règles
 * (règles communes) → mémoire → annuaire des agents → heritage**. Le SDK chaîne
 * les extensions qui renvoient `systemPrompt` ; chacune CONCATÈNE au prompt
 * courant (sauf le prompt du tour, qui le REMPLACE en premier, et les consignes,
 * qui s'INSÈRENT après `</personnalite>`), donc un ordre inversé ferait passer un
 * bloc APRÈS un autre sans l'écraser (mais changerait le sens donné au modèle).
 * Cette fonction est extraite pour être VERROUILLÉE par un test d'ordre (voir
 * `tests/pi/prompt-regles-et-ordre.test.ts`).
 *
 * ⚠️ PROMPT DU TOUR EN PREMIER (2026-11-14) : identité, personnalité, prompt du
 * rôle et liste d'outils sont RELUS à chaque tour et reposés comme BASE. Le
 * prompt du host n'est plus figé : éditer la personnalité prend effet au message
 * suivant, sans redémarrage (bug « grolaf répond je suis Yuki »).
 *
 * ⚠️ IL N'Y A TOUJOURS PAS D'EXTENSION DE PERSONNALITÉ séparée (décision
 * utilisateur du 2026-11-14) : la personnalité a UNE seule source,
 * `prompts.personnalite`, et c'est le prompt du tour qui la compose à partir du
 * point d'assemblage unique (`src/llm/prompt-systeme.ts`). Le fichier
 * `personality.md` n'est jamais concaténé ici : il n'amorce que la clé.
 *
 * ⚠️ Les RÈGLES restent une extension (relues à CHAQUE tour, à chaud) : elles
 * sont donc concaténées en DERNIER, dans un bloc balisé `<regles>` dont l'en-tête
 * déclare explicitement qu'elles PRIMENT sur la personnalité en cas de conflit
 * (`src/rules/rules.ts`). C'est le choix retenu pour la priorité : primauté
 * DÉCLARÉE dans le prompt, plutôt qu'un ordre de concaténation implicite.
 */
export function buildInlineExtensions(
  options: Pick<
    PiHostOptions,
    | "promptDuTour"
    | "rules"
    | "consignes"
    | "memory"
    | "directory"
    | "heritage"
    | "reactions"
    | "images"
    | "imageRequestBudgetBytes"
    | "logger"
  >,
): InlineExtension[] {
  const extensionFactories: InlineExtension[] = [];
  if (options.promptDuTour) {
    // ⚠️ EN PREMIER DE TOUT : cette extension REMPLACE le prompt de base du tour
    // (identité → personnalité → prompt du rôle → `<outils>`, plus la consigne de
    // voix) par la composition RELUE à cet instant. Elle doit donc passer AVANT
    // les extensions qui s'y INSÈRENT (consignes) ou le concatènent (règles) :
    // l'ordre des blocs reste identité → personnalité → consignes/faits → prompt
    // système → outils → règles (les règles toujours en dernier).
    extensionFactories.push(
      createPromptDuTourExtensionFactory(options.promptDuTour, {
        logger: options.logger,
      }),
    );
  }
  if (options.consignes) {
    // ⚠️ EN PREMIER dans la CHAÎNE : l'extension INSÈRE ses blocs APRÈS
    // `</personnalite>` (elle ne se contente pas de concaténer), donc l'ordre
    // voulu est identité → personnalité → consignes/faits → prompt système →
    // outils. Les RÈGLES passent ensuite et restent donc EN DERNIER : elles
    // priment sur les consignes d'un bot.
    extensionFactories.push(
      createConsignesExtensionFactory(options.consignes, {
        logger: options.logger,
      }),
    );
  }
  if (options.rules) {
    // EN PREMIER dans la CHAÎNE : les règles strictes de l'utilisateur sont donc
    // le PREMIER bloc concaténé après le prompt composé. Leur en-tête déclare
    // qu'elles priment sur la personnalité (priorité règles > personnalité >
    // mémoire), que le texte soit placé avant ou après.
    extensionFactories.push(
      createRulesExtensionFactory(options.rules, {
        logger: options.logger,
      }),
    );
  }
  if (options.memory) {
    extensionFactories.push(
      createMemoryExtensionFactory(options.memory, {
        syntheticUserPrefixes: SYNTHETIC_USER_PREFIXES,
      }),
    );
  }
  if (options.directory) {
    // La liste des machines pilotables est visible dès le départ ; l'état
    // (connecté/hors ligne), trop changeant, reste dans les outils.
    extensionFactories.push(
      createAgentRosterExtensionFactory(options.directory, {
        logger: options.logger,
      }),
    );
  }
  if (options.heritage) {
    // Signale l'EXISTENCE de l'archive (une ligne, jamais le contenu)
    // uniquement quand elle contient au moins une entrée.
    extensionFactories.push(
      createHeritageExtensionFactory(options.heritage, { logger: options.logger }),
    );
  }
  if (options.reactions) {
    // RÉACTIONS de l'utilisateur : DONNÉE de retour injectée dans le prompt
    // système du tour suivant (bornée aux N dernières). En DERNIER : elle
    // n'écrase rien, elle s'ajoute après la mémoire, l'annuaire et l'archive.
    extensionFactories.push(createReactionsExtensionFactory(options.reactions));
  }
  if (options.images) {
    // IMAGES : la LISTE des styles (workflows ComfyUI) est rappelée à chaque tour
    // — elle sert à CHOISIR le workflow, jamais à composer le prompt. Relue à
    // chaud : un workflow importé est connu au tour suivant, sans redémarrage.
    extensionFactories.push(
      createImageStylesExtensionFactory(options.images.styles, {
        logger: options.logger,
      }),
    );
  }
  if (options.imageRequestBudgetBytes) {
    // ⚠️ BORNE DES IMAGES SUR LE FIL : en DERNIER, mais elle ne touche pas au
    // prompt système — elle n'agit que sur l'événement `context` (la copie des
    // messages envoyée à chaque appel modèle). Sans elle, une image déjà vue
    // repart à CHAQUE tour et le fournisseur finit par répondre
    // `500 « request entity too large »` malgré un contexte texte minuscule.
    extensionFactories.push(
      createImageBudgetExtensionFactory({
        budgetBytes: options.imageRequestBudgetBytes,
        logger: options.logger,
      }),
    );
  }
  return extensionFactories;
}

/**
 * Fabrique le host embarqué à partir du SDK Pi.
 */
export function createSdkPiHost(options: PiHostOptions): PiHost {
  const logger = options.logger;
  const llmAvailable =
    typeof options.llmAvailable === "function"
      ? options.llmAvailable
      : () => options.llmAvailable ?? true;
  const paths: PiPaths = resolvePiPaths({
    agentDir: options.agentDir,
    cwd: options.cwd,
    home: options.home ?? join(options.agentDir, "..", "home"),
    ...(options.sessionsDir ? { sessionsDir: options.sessionsDir } : {}),
    ...(options.settingsSeedPath
      ? { settingsSeedPath: options.settingsSeedPath }
      : {}),
  });

  const sessions = new Map<string, SessionRecord>();
  const globalListeners = new Set<PiEventListener>();
  const runContext = createRunContextTracker();

  let settingsManager: SettingsManager | undefined;
  let modelRuntime: Awaited<ReturnType<typeof getSharedModelRuntime>> | undefined;
  let resolvedModel: SdkModel | undefined;
  let resolvedThinking: PiThinkingLevel | undefined;
  /**
   * CAPACITÉ VISION du modèle de conversation, relue à CHAQUE appel :
   * `resolvedModel` est re-résolu à chaud (`applyLlmConfig`) et sa déclaration
   * `input` vient de `models.json` (déclaration de VISION du modèle).
   * ⚠️ Sans `"image"`, aucune image n'est jointe par les outils (`generer_image`,
   * `capture_libraire`) ni par un message : le SDK remplacerait la partie image
   * par « (tool image omitted: model does not support images) » et le modèle
   * croirait l'avoir vue. Absent (modèle non résolu) ⇒ on n'invente rien : oui.
   */
  const conversationReceivesImages = (): boolean =>
    resolvedModel !== undefined ? sdkModelSupportsImages(resolvedModel) : true;
  /** Config PARTAGÉE par tous les runtimes (résolue une fois dans `doStart`). */
  let customTools: ToolDefinition[] = [];
  let extensionFactories: InlineExtension[] = [];
  /**
   * Conversation FOCALISÉE (celle que l'UI suit). E0 : le focus n'est qu'un
   * POINTEUR — le changer ne tue plus le run d'une autre conversation.
   */
  let currentRecord: SessionRecord | undefined;
  let ready = false;
  let startPromise: Promise<void> | undefined;
  let restoreEnv: (() => void) | undefined;
  let unsubscribeExternal: (() => void) | undefined;

  function emitEvent(event: PiEvent): void {
    for (const listener of globalListeners) {
      safeCall(listener, event);
    }
    const record = sessions.get(event.sessionId);
    if (record) {
      for (const listener of record.listeners) {
        safeCall(listener, event);
      }
    }
  }

  function safeCall(listener: PiEventListener, event: PiEvent): void {
    try {
      listener(event);
    } catch (error) {
      logger.warn("pi.listener.error", {
        session_id: event.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function resolveStart(run: RunItem): void {
    run.resolveStart?.();
    run.resolveStart = undefined;
  }

  function currentState(record: SessionRecord): PiSessionStateName {
    return record.state;
  }

  function buildState(record: SessionRecord): SessionState {
    const transcript: TranscriptEntry[] = record.transcript.map((entry) => ({
      role: entry.role,
      text: entry.text,
      ...(entry.id !== undefined ? { id: entry.id } : {}),
      ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
      ...(entry.metrics !== undefined ? { metrics: entry.metrics } : {}),
      ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
      ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
      ...(entry.ack !== undefined ? { ack: entry.ack } : {}),
      ...(entry.tools !== undefined ? { tools: entry.tools } : {}),
    }));
    if (record.partial.length > 0) {
      // Le contenu en cours est un message À PART ENTIÈRE : l'accusé du run, lui,
      // a déjà SA propre entrée (poussée à la décision), donc sa propre bulle
      // au-dessus. Rien à rattacher ici.
      transcript.push({
        role: "assistant",
        text: record.partial,
      });
    }
    // ⚠️ ÉTAT VIVANT, jamais déduit du transcript : l'attente (« premier contenu
    // pas encore arrivé ») et les jobs d'arrière-plan ENCORE ouverts viennent du
    // serveur. C'est ce qui permet à l'interface de RESTAURER les indicateurs
    // d'une conversation que l'on rouvre (le transcript n'en garde aucune trace).
    // Un job sans statut connu est compté « en cours » : il est NON terminal.
    const jobs: SessionJobInfo[] = activeJobsFor(record.sessionId).map((job) => ({
      jobId: job.jobId,
      task: job.task,
      status: job.status ?? "running",
      ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
    }));
    return {
      sessionId: record.sessionId,
      state: currentState(record),
      ...(record.activeRunId ? { activeRunId: record.activeRunId } : {}),
      ...(record.state === "streaming"
        ? { awaitingFirstToken: record.partial.length === 0 }
        : {}),
      ...(jobs.length > 0 ? { jobs } : {}),
      transcript,
    };
  }

  /**
   * Émet un delta de CONTENU (corps de réponse) et retient qu'elle a parlé.
   *
   * ⚠️ Seul chemin d'émission du contenu : c'est ce qui garantit que
   * `saidContent` est toujours à jour (et donc qu'un accusé ne peut pas
   * s'ajouter après coup à un tour qui a déjà répondu).
   */
  function emitContentDelta(record: SessionRecord, run: RunItem, text: string): void {
    if (text.length === 0) return;
    run.saidContent = true;
    run.instrumentation.markFirstToken();
    emitEvent({
      type: "delta",
      sessionId: record.sessionId,
      runId: run.runId,
      channel: "content",
      text,
    });
  }

  /**
   * ⚠️ Le texte retenu peut-il encore être un accusé ?
   *
   * Il le peut tant qu'il tient en UNE ligne ET reste sous la borne
   * (`ACK_MAX_CHARS`). Au-delà : c'est une réponse, on le relâche comme contenu
   * ordinaire (PIÈGE ⑥ : un pavé n'est jamais une ligne de statut).
   */
  function ackHoldMustRelease(held: string): boolean {
    return held.length > ACK_MAX_CHARS || /[\r\n]/.test(held);
  }

  /**
   * DÉCIDE de l'accusé du run pour ce message, et l'émet. Renvoie `true` quand
   * l'accusé EST le texte de ce message (⇒ ce texte ne doit pas partir comme
   * contenu).
   *
   * Trois issues, et trois seulement :
   *  1. le MODÈLE a écrit une phrase courte ⇒ elle devient l'accusé (tel quel) ;
   *  2. il n'a rien écrit (il va droit à l'outil) ⇒ REPLI EN DUR, en ROTATION
   *     (jamais deux fois la même phrase de suite) ;
   *  3. il a déjà parlé dans ce run, ou écrit un texte trop long ⇒ AUCUN accusé.
   *
   * ⚠️ AUCUN appel modèle, aucune E/S, aucune estimation : la décision est un
   * test de forme sur un texte DÉJÀ produit. L'accusé ne coûte donc pas un tour
   * de plus ni une milliseconde de latence de modèle.
   */
  function maybeAcknowledge(
    record: SessionRecord,
    run: RunItem,
    tool: string,
    candidate: string,
    at?: number,
  ): boolean {
    // Une seule ligne par run, et jamais quand l'action n'est pas un déclencheur.
    if (run.acked === true) return false;
    const wasHolding = run.ackHolding === true;
    run.ackHolding = false;
    run.ackCandidate = "";
    if (!wasHolding || run.saidContent === true) return false;

    const fromModel = ackShapedText(candidate);
    let text: string;
    let source: "model" | "fallback";
    if (fromModel !== undefined) {
      text = fromModel;
      source = "model";
    } else {
      // Texte trop long ou multiligne : ce n'est pas un accusé mais une vraie
      // réponse ⇒ elle part comme contenu, et AUCUN repli ne s'y ajoute.
      if (candidate.trim().length > 0) return false;
      const fallback = ackFallbackText(tool, record.ackFallbacks);
      if (fallback === undefined) return false;
      record.ackFallbacks += 1;
      text = fallback;
      source = "fallback";
    }

    run.acked = true;
    run.ack = { tool, text };
    run.ackSource = source;
    // ⚠️ VERSÉ AU TRANSCRIPT (et non seulement émis) : l'accusé est un MESSAGE À
    // PART ENTIÈRE, qui ouvre SA PROPRE bulle. Il prend donc sa place MAINTENANT —
    // avant l'image que l'action va produire et avant le texte final du tour —
    // ce qui donne l'ordre ACCUSÉ → IMAGE → RÉPONSE, en direct comme au
    // rechargement (le transcript est la source de ce que l'UI affiche).
    // Persisté à part (`yuki.run_ack`) en fin de run.
    if (!run.ackEntry) {
      const entry: TranscriptEntry = {
        role: "assistant",
        text: "",
        ack: text,
        timestamp: at ?? Date.now(),
      };
      record.transcript.push(entry);
      run.ackEntry = entry;
    }
    // L'accusé est la PREMIÈRE chose que l'utilisateur voit du tour : c'est bien
    // le premier jeton visible, donc il arrête le chronomètre TTFT.
    run.instrumentation.markFirstToken();
    // MESURE DU TAUX DE REPLI : une ligne par accusé, avec son ORIGINE. Si les
    // `fallback` dominent, c'est la consigne du prompt qu'il faut renforcer.
    logger.info("pi.ack", {
      session_id: record.sessionId,
      run_id: run.runId,
      tool,
      source,
    });
    emitEvent({
      type: "ack",
      sessionId: record.sessionId,
      runId: run.runId,
      tool,
      text,
      source,
    });
    return source === "model";
  }

  function handleSdkEvent(record: SessionRecord, raw: unknown): void {
    const event = raw as { type?: unknown };
    switch (event.type) {
      case "agent_start": {
        const run = record.currentRun;
        if (!run) return;
        run.agentStarted = true;
        resolveStart(run);
        if (!run.emittedRunStarted) {
          run.emittedRunStarted = true;
          run.instrumentation.markStage(PHASE.runStarted);
          emitEvent({
            type: "run_started",
            sessionId: record.sessionId,
            runId: run.runId,
            // ⚠️ Un prompt synthétique (report de job, résultat de commande
            // validée) ne diffuse JAMAIS son texte comme `userText` : il
            // entrerait sinon dans le buffer de rejeu / le snapshot et
            // ferait fuiter la sortie d'une machine dans l'historique.
            ...(isSyntheticOrigin(run.origin) ? {} : { userText: run.text }),
            ...(run.origin !== undefined ? { origin: run.origin } : {}),
            ...(run.jobId !== undefined ? { jobId: run.jobId } : {}),
          });
        }
        // Abort demandé avant que le run ne démarre réellement.
        if (run.abortRequested) {
          void record.session.abort().catch(() => undefined);
        }
        return;
      }
      case "tool_execution_start": {
        // ⚠️ FILET DE SÉCURITÉ. La décision d'accusé est prise à `message_end`
        // (le message du SDK porte alors son `toolCall`, donc on sait que
        // l'action démarre — et c'est AVANT l'exécution de l'outil). Ce passage
        // couvre un hôte qui n'émettrait pas `message_end` : on décide alors sur
        // le texte déjà streamé. Idempotent (`run.acked`, `ackHolding`).
        const run = record.currentRun;
        if (!run) return;
        const toolName = (raw as { toolName?: unknown }).toolName;
        if (typeof toolName !== "string") return;
        // PASTILLE d'outil : émise AVANT toute autre chose, indépendamment de
        // la décision d'accusé (les deux ne se conditionnent pas).
        const callId = (raw as { toolCallId?: unknown }).toolCallId;
        const args = clipToolText((raw as { args?: unknown }).args);
        emitEvent({
          type: "tool_call",
          sessionId: record.sessionId,
          runId: run.runId,
          callId: typeof callId === "string" ? callId : "",
          tool: toolName,
          ...(args !== "" ? { args } : {}),
        });
        if (run.ackHolding !== true) return;
        maybeAcknowledge(record, run, toolName, run.ackCandidate ?? "");
        return;
      }
      case "tool_execution_end": {
        // PASTILLE d'outil : l'outil a rendu la main. Le RÉSULTAT est borné ici
        // (jamais la sortie brute d'une commande dans la trame) ; `isError`
        // laisse l'interface dire l'échec sans jamais l'inventer.
        const run = record.currentRun;
        if (!run) return;
        const toolName = (raw as { toolName?: unknown }).toolName;
        if (typeof toolName !== "string") return;
        const callId = (raw as { toolCallId?: unknown }).toolCallId;
        const result = clipToolText((raw as { result?: unknown }).result);
        emitEvent({
          type: "tool_result",
          sessionId: record.sessionId,
          runId: run.runId,
          callId: typeof callId === "string" ? callId : "",
          tool: toolName,
          ...(result !== "" ? { result } : {}),
          ...((raw as { isError?: unknown }).isError === true ? { isError: true } : {}),
        });
        return;
      }
      case "message_start": {
        const run = record.currentRun;
        if (!run) return;
        // ⚠️ Un message ASSISTANT commence : son TEXTE peut être l'accusé (le
        // modèle écrit d'abord une phrase, PUIS appelle l'outil dans le même
        // tour). On RETIENT donc son début, sans rien émettre, jusqu'à savoir.
        const role = (raw as { message?: { role?: unknown } }).message?.role;
        if (role !== "assistant") return;
        run.ackHolding = run.acked !== true;
        run.ackCandidate = "";
        return;
      }
      case "message_update": {
        const run = record.currentRun;
        if (!run) return;
        const assistantEvent = (raw as {
          assistantMessageEvent?: RawAssistantMessageEvent;
        }).assistantMessageEvent;
        if (!assistantEvent) return;
        const channel = channelForAssistantEvent(assistantEvent);
        if (!channel) return;
        const text = deltaText(assistantEvent);
        if (text.length === 0) return;
        if (channel === "content") {
          if (run.ackHolding === true) {
            const held = (run.ackCandidate ?? "") + text;
            if (!ackHoldMustRelease(held)) {
              // Le texte est RETENU : `record.partial` ne le contient pas (il
              // reste l'image exacte de ce qui a été ÉMIS), donc rien n'est
              // affiché, rien n'est prononcé, rien n'est mémorisé pour l'instant.
              run.ackCandidate = held;
              return;
            }
            // Il ne peut plus être un accusé (trop long, ou plusieurs lignes) :
            // on le relâche d'un bloc et la suite redevient un flux normal.
            run.ackHolding = false;
            run.ackCandidate = "";
            record.partial = held;
            emitContentDelta(record, run, held);
            return;
          }
          record.partial += text;
          emitContentDelta(record, run, text);
          return;
        }
        // Canal `thinking` : jamais retenu (ce n'est jamais un accusé), jamais
        // dans le transcript.
        run.instrumentation.markFirstToken();
        emitEvent({
          type: "delta",
          sessionId: record.sessionId,
          runId: run.runId,
          channel,
          text,
        });
        return;
      }
      case "turn_end": {
        const run = record.currentRun;
        if (!run) return;
        run.instrumentation.markStage(PHASE.turnEnd);
        const message = (raw as { message?: RawAgentMessage }).message;
        if (message) {
          const usage = usageFromMessage(message);
          if (usage) {
            run.usage = usage;
            run.instrumentation.setUsage(usage);
          }
        }
        return;
      }
      case "message_end": {
        const run = record.currentRun;
        const message = (raw as { message?: RawAgentMessage }).message;
        if (!run || !message || message.role !== "assistant") return;
        const finishReason = finishReasonForMessage(message);
        if (finishReason === "error") {
          run.sawError = true;
          // ⚠️ LA CAUSE EST ICI. Le SDK pose le message BRUT du fournisseur
          // (statut HTTP + corps) sur `message.errorMessage` ; sans cette
          // reprise, l'échec sortait sans AUCUNE cause (`stage=error` muet,
          // UI générique). On assainit (jamais de clé/token) et on journalise
          // la cause brute ; le message d'affichage est mappé en français.
          const rawError = errorTextFromMessage(message);
          if (rawError && !run.rawError) {
            run.rawError = rawError;
            run.errorMessage = describeModelError(rawError);
            logger.warn("pi.run.error", {
              session_id: record.sessionId,
              run_id: run.runId,
              error: rawError,
            });
          }
        }
        if (finishReason === "abort") run.sawAbort = true;
        const usage = usageFromMessage(message);
        if (usage) {
          run.usage = usage;
          run.instrumentation.setUsage(usage);
        }
        // Transcript = CONTENU SEUL : les blocs `thinking` sont exclus.
        const content = contentTextFromMessage(message);
        // ⚠️ DÉCISION DE L'ACCUSÉ — ICI, ET NULLE PART AILLEURS. Le message porte
        // son `content` AUTORITATIF, donc on sait à la fois son TEXTE et s'il
        // contient un appel d'outil d'ACTION LONGUE. C'est décisif: `message_end`
        // précède TOUJOURS `tool_execution_start` (voir `agent-loop.js` du SDK),
        // donc l'accusé part AVANT que l'action ne démarre, sans aucun appel
        // modèle supplémentaire (c'est le texte du tour lui-même).
        const ackTool = firstAckToolCall(message.content);
        const ackOwnsText =
          ackTool !== undefined &&
          maybeAcknowledge(
            record,
            run,
            ackTool,
            content,
            messageTimestamp(message),
          );
        // TEXTE D'AFFICHAGE de ce message : sans l'accusé quand c'est lui qui
        // vient d'être reconnu (il n'est PAS une réponse : il vit dans `run.ack`).
        const body = ackOwnsText ? "" : content;
        // Rattrapage : le contenu autoritatif du message peut contenir un
        // suffixe JAMAIS streamé (`text_delta` absent chez certains
        // fournisseurs). Sans ce delta, l'UI **live** resterait vide et le TTS
        // muet, alors que la réponse existe. On ne réémet que le suffixe
        // manquant (aucun doublon dans le cas normal où `partial === content`).
        // ⚠️ On calcule le suffixe sur le CORPS (accusé retiré) : sinon un texte
        // retenu sortirait ici comme contenu, et l'accusé redeviendrait prononcé.
        const suffix = unstreamedContentSuffix(record.partial, body);
        if (suffix.length > 0) {
          run.instrumentation.markFirstToken();
          record.partial += suffix;
          emitContentDelta(record, run, suffix);
        }
        const text = body.length > 0 ? body : content.length === 0 ? record.partial : "";
        // Texte du DERNIER message assistant persisté par le SDK : contrôle
        // d'intégrité de la persistance, séparé de l'entrée d'affichage (qui peut
        // être une FUSION de plusieurs messages).
        // ⚠️ C'est le CONTENU AUTORITATIF (`content`), accusé COMPRIS : c'est
        // exactement ce que le SDK a écrit dans la session, et c'est à lui que
        // `persistRunMetrics`/`resolveAssistantEntryId` comparent le message au
        // bout de la branche. Il est donc posé MÊME quand la bulle n'a rien à
        // afficher (message qui n'était QUE l'accusé).
        run.lastAssistantText = content.length > 0 ? content : record.partial;
        if (text.length > 0) {
          // ⚠️ CONTINUITÉ D'UN MÊME RUN — le client ne crée qu'UN SEUL bloc par
          // run : le flux de deltas n'expose AUCUNE frontière de message, donc
          // un 2e message assistant du même run (suite après un steer
          // UTILISATEUR, tour d'outil) serait rendu dans le MÊME bloc que le
          // précédent. Le snapshot/rechargement DOIT refléter exactement ce
          // bloc unique : on FUSIONNE le texte dans la même entrée de
          // transcript (au lieu d'en pousser une seconde, qui afficherait deux
          // bulles et couperait une fence de code ouverte).
          const previous = record.transcript[record.transcript.length - 1];
          if (run.assistantEntry && previous === run.assistantEntry) {
            run.assistantEntry.text += text;
          } else {
            const assistantEntry: TranscriptEntry = {
              role: "assistant",
              text,
              // ⚠️ L'accusé n'est PAS recopié ici : il a SA PROPRE entrée (donc sa
              // propre bulle), poussée AVANT celle-ci. Il ne peut donc pas se
              // répéter dans le corps de la réponse, et l'image générée entre les
              // deux garde sa place entre les deux bulles.
              timestamp: messageTimestamp(message) ?? Date.now(),
            };
            record.transcript.push(assistantEntry);
            // Miroir de l'entrée de session que le SDK vient de persister : elle
            // recevra les statistiques (`run_metrics`) si le run se termine bien.
            run.assistantEntry = assistantEntry;
          }
        }
        // Le message est clos : plus rien à retenir (même s'il n'a rien produit
        // d'affichable, par exemple un message qui n'était QUE l'accusé).
        run.ackHolding = false;
        run.ackCandidate = "";
        record.partial = "";
        return;
      }
      default:
        return;
    }
  }

  /**
   * Reconstruit le transcript de l'UI depuis la session reprise. Le SDK a déjà
   * hydraté le contexte du modèle (`agent.state.messages`) : sans cela, l'UI
   * repartirait VIDE alors que le modèle a gardé l'historique (bug corrigé ici).
   *
   * Source : la branche ACTIVE du `SessionManager` (racine → feuille), qui
   * contient tout l'historique — y compris les messages résumés par une
   * compaction, comme le scrollback live qui n'est jamais tronqué. Un échec de
   * lecture ne doit pas empêcher le démarrage : on journalise et on repart vide.
   */
  function restoreTranscript(session: AgentSession): TranscriptEntry[] {
    try {
      return transcriptFromEntries(session.sessionManager.getBranch(), {
        syntheticUserPrefixes: SYNTHETIC_USER_PREFIXES,
      });
    } catch (error) {
      logger.warn("pi.transcript.restore.failed", {
        session_id: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  function attachRecord(runtime: AgentSessionRuntime): SessionRecord {
    const session = runtime.session;
    const record: SessionRecord = {
      sessionId: session.sessionId,
      runtime,
      session,
      unsubscribe: () => undefined,
      state: "idle",
      transcript: restoreTranscript(session),
      partial: "",
      listeners: new Set(),
      queue: [],
      pendingUserSteers: [],
      ackFallbacks: 0,
    };
    record.unsubscribe = session.subscribe((event) => {
      handleSdkEvent(record, event);
    });
    sessions.set(record.sessionId, record);
    return record;
  }

  /**
   * Retire une session du registre et FERME son runtime (services, extensions,
   * ressources) ⇒ aucun runtime orphelin. Asynchrone : `dispose()` l'est.
   */
  async function detachRecord(record: SessionRecord): Promise<void> {
    try {
      record.unsubscribe();
    } catch {
      // ignore
    }
    sessions.delete(record.sessionId);
    try {
      await record.runtime.dispose();
    } catch (error) {
      logger.warn("pi.session.dispose.failed", {
        session_id: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * E5 — Interroge la VÉRITÉ de complétion (port de délégation → `JobStore`).
   * Ne lève JAMAIS : une erreur de lecture est journalisée et traitée comme
   * « pas de travail en attente » (on ne bloque pas un tour pour un diagnostic).
   */
  function hasPendingWork(sessionId: string): boolean {
    try {
      return options.delegation?.hasPendingWork(sessionId) ?? false;
    } catch (error) {
      logger.warn("pi.pending_work.query.failed", {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * E5 — Quand un job atteint un état terminal, on recalcule l'état de sa
   * session SI aucun run n'est en vol (un run en vol reprendra la main à sa fin
   * via `finalizeRun`). Différé d'une microtâche : le report du job (qui reste
   * « du travail non achevé » tant qu'il n'est pas livré) est mis en lot JUSTE
   * APRÈS l'événement terminal.
   */
  function scheduleWaitingRefresh(event: PiEvent): void {
    if (event.type !== "job_finished") return;
    const sessionId = event.sessionId;
    queueMicrotask(() => {
      const record = sessions.get(sessionId);
      if (!record || record.currentRun) return;
      const next: PiSessionStateName = hasPendingWork(record.sessionId)
        ? "waiting"
        : record.state === "error"
          ? "error"
          : "idle";
      if (record.state === next) return;
      record.state = next;
      if (next !== "waiting") record.activeRunId = undefined;
      emitEvent({ type: "state", sessionId: record.sessionId, state: next });
    });
  }

  /**
   * E4/relais — Jobs d'arrière-plan NON terminaux de CETTE conversation, lus
   * dans le `JobStore` (source de vérité : `job_id`, intitulé, statut
   * `queued`/`running`). C'est cette information qui est injectée dans le prompt
   * du léger (via l'extension de relais) pour qu'il sache QUOI relayer. Une
   * lecture en échec est journalisée et traitée comme « aucun job ».
   */
  function activeJobsFor(sessionId: string): PendingJobEntry[] {
    if (!options.delegation) return [];
    try {
      return options.delegation.pendingJobs(sessionId).map((job) => ({
        jobId: job.jobId,
        task: job.task,
        status: job.status,
        ...(job.startedAt !== undefined ? { startedAt: job.startedAt } : {}),
      }));
    } catch (error) {
      logger.warn("delegation.pending_jobs.query.failed", {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * ⚠️ FILET DÉTERMINISTE « PAS DE STEER ORPHELIN » — le correctif qui aurait
   * sauvé le scénario réel : la demande de l'utilisateur arrivée PENDANT un run
   * n'était lue qu'au rapport du job, donc trop tard.
   *
   * Un message UTILISATEUR livré en `steer` peut ne PAS être consommé avant la
   * fin du run (`runLoop` ne polle la file de steering qu'au début d'un tour et
   * entre deux tours). Sans ce filet, il ne serait lu qu'au PROCHAIN tour — en
   * pratique le rapport d'un job, donc après la fin du travail. On le détecte
   * ICI, à la fin du run, et on le REJOUE immédiatement comme un tour neuf.
   *
   * Source de vérité : la file de steering du SDK (`getSteeringMessages`), purgée
   * à la livraison de chaque message. La livraison étant FIFO, les messages
   * ENCORE en attente sont la QUEUE des steers suivis : on ne rejoue jamais un
   * steer déjà consommé.
   */
  function drainOrphanUserSteers(record: SessionRecord): RunItem[] {
    const tracked = record.pendingUserSteers;
    record.pendingUserSteers = [];
    if (tracked.length === 0) return [];
    let pending: readonly string[] | undefined;
    try {
      pending = record.session.getSteeringMessages();
    } catch {
      // Session de test sans file de steering : rien d'orphelin à récupérer.
      pending = undefined;
    }
    if (!pending || pending.length === 0) return [];
    const count = Math.min(pending.length, tracked.length);
    const orphans = tracked.slice(tracked.length - count);
    // Purge la file du SDK : ces textes vont être REJOUÉS comme tours neufs ; les
    // laisser en file les injecterait DEUX fois (prompt + steer).
    try {
      record.session.clearQueue();
    } catch {
      // ignore : on a déjà nos textes, la purge est une optimisation.
    }
    return orphans;
  }

  /**
   * Rejoue un message UTILISATEUR orphané comme un TOUR NEUF : nouvel `runId` et
   * instrumentation FRAÎCHE (le temps d'attente ne doit pas gonfler les stats du
   * tour rejoué). Le message reste UN VRAI message : `transcriptPushed` est
   * conservé (déjà versé au transcript à l'instant du steer, jamais dupliqué) et
   * `storedText`/`sentAt` d'origine sont repris (même horodatage), de sorte que le
   * SDK le persiste une seule fois, inchangé, à sa consommation.
   */
  function reissueUserRun(record: SessionRecord, run: RunItem): RunItem {
    const next = makeRunItem(
      newRunId(),
      run.text,
      record.sessionId,
      logger,
      emitEvent,
      run.origin !== undefined ? { origin: run.origin } : {},
    );
    next.storedText = run.storedText;
    next.sentAt = run.sentAt;
    next.transcriptPushed = true;
    return next;
  }

  function finalizeRun(
    record: SessionRecord,
    run: RunItem,
    reason: RunFinishReason,
  ): void {
    // ⚠️ FILET : un texte encore RETENU à la fin du run (hôte qui n'émettrait pas
    // `message_end`) ne doit pas être perdu — il n'a jamais été émis comme
    // contenu, donc il n'existe nulle part. On le relâche comme contenu
    // ordinaire : c'est une réponse, pas un accusé (la décision n'a pas eu lieu).
    if (run.ackHolding === true) {
      const held = run.ackCandidate ?? "";
      run.ackHolding = false;
      run.ackCandidate = "";
      if (held.length > 0) {
        record.partial += held;
        emitContentDelta(record, run, held);
      }
      record.partial = "";
    }
    run.instrumentation.setUsage(run.usage);
    // ⚠️ Un `stage=error` DOIT porter sa cause (brute, assainie) : c'est ce qui
    // manquait et qui a rendu un échec réel indiagnosticable.
    run.instrumentation.complete(
      reason,
      run.rawError ? { error: run.rawError } : {},
    );
    // ⚠️ IDENTIFIANT DE CORRÉLATION (réactions) : celui de l'entrée de session
    // RÉELLEMENT persistée par ce run — le MÊME dont les statistiques sont
    // l'enfant (`parentId`). Aucun second identifiant n'est inventé : c'est ce
    // qui garantit qu'une réaction reste attachée au BON message.
    const entryId = resolveAssistantEntryId(record, run);
    if (run.assistantEntry && !run.assistantEntry.id && entryId) {
      run.assistantEntry.id = entryId;
    }
    // ⚠️ FILET — ACCUSÉ DÉJÀ VERSÉ, mais aucune entrée : cela ne doit pas arriver
    // (l'entrée est poussée à la décision). On la crée ici plutôt que de laisser
    // le run sans bulle, sans jamais la DUPLIQUER (`run.ackEntry`).
    if (run.ack && !run.ackEntry) {
      const entry: TranscriptEntry = {
        role: "assistant",
        text: "",
        ack: run.ack.text,
        timestamp: Date.now(),
      };
      // AVANT l'entrée de la réponse quand elle existe : l'accusé la précède
      // toujours dans le fil (jamais de réponse avant son accusé).
      const answerIndex =
        run.assistantEntry === undefined
          ? -1
          : record.transcript.indexOf(run.assistantEntry);
      if (answerIndex >= 0) record.transcript.splice(answerIndex, 0, entry);
      else record.transcript.push(entry);
      run.ackEntry = entry;
    }
    // ⚠️ ACCUSÉ SANS CONTENU AFFICHABLE (run qui s'achève sur une action, dont le
    // message ne portait QUE l'accusé) : la bulle de l'accusé EST le message. Elle
    // reçoit alors l'identifiant de corrélation (réactions, statistiques) — alors
    // qu'une réponse existe, l'accusé n'en porte AUCUN : les actions d'un message
    // restent attachées à la RÉPONSE, jamais à sa ligne de statut.
    if (!run.assistantEntry && run.ackEntry) {
      run.assistantEntry = run.ackEntry;
      if (!run.assistantEntry.id && entryId) run.assistantEntry.id = entryId;
    }
    emitEvent({
      type: "run_finished",
      sessionId: record.sessionId,
      runId: run.runId,
      reason,
      ...(run.usage ? { usage: run.usage } : {}),
      ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
      ...(run.assistantEntry?.id ? { entryId: run.assistantEntry.id } : {}),
    });
    // Les statistiques temps réel (`run_summary`) et celles PERSISTÉES doivent
    // être EXACTEMENT les mêmes : on réutilise la synthèse déjà émise.
    const summary = run.instrumentation.emitSummary();
    // Ordre VOLONTAIRE : les statistiques d'abord (elles ont besoin du message
    // au bout de la branche), puis l'accusé (enfant de la chaîne).
    persistRunMetrics(record, run, reason, summary);
    persistRunAck(record, run);

    record.currentRun = undefined;
    record.activeRunId = undefined;
    record.partial = "";
    // ⚠️ E5 — VERROU ANTI-MENSONGE : la vérité de complétion vit dans le
    // `JobStore`, JAMAIS dans le texte du modèle. Tant qu'il reste du travail
    // NON achevé pour cette session (job non terminal ou résultat pas encore
    // livré), l'état affiché est `waiting` — même si l'assistant vient d'écrire
    // « c'est fait ». Le badge UI ne disparaît qu'à la livraison du résultat.
    const outstanding = hasPendingWork(record.sessionId);
    record.state =
      reason === "error" ? "error" : outstanding ? "waiting" : "idle";
    runContext.clear(record.sessionId);
    emitEvent({
      type: "state",
      sessionId: record.sessionId,
      state: record.state,
    });

    // ⚠️ FILET « PAS DE STEER ORPHELIN » : un message utilisateur non consommé à
    // la fin du run rouvre un tour TOUT DE SUITE (jamais attendre le rapport du
    // job). PRIORITAIRE sur la file : c'est ce que l'utilisateur vient d'écrire.
    const orphans = drainOrphanUserSteers(record);
    if (orphans.length > 0) {
      const reissued = orphans.map((orphan) => reissueUserRun(record, orphan));
      const [first, ...rest] = reissued;
      if (rest.length > 0) record.queue.unshift(...rest);
      void startRun(record, first);
      return;
    }

    const next = record.queue.shift();
    if (next) {
      void startRun(record, next);
    }
  }

  /**
   * Identifiant de l'ENTRÉE DE SESSION qui porte le message assistant affiché par
   * ce run, ou `undefined`.
   *
   * ⚠️ C'est la SEULE corrélation admise pour une réaction : le même identifiant
   * que celui dont les statistiques sont l'enfant via `parentId`. On le lit dans
   * la branche RÉELLE du SDK, jamais dans un compteur local (un index d'affichage
   * se décale dès qu'un message est ajouté).
   *
   * Le message au bout de la branche est d'abord essayé (cas normal : le SDK
   * vient de le persister). À défaut — fin de tour sur un appel d'outil sans
   * texte, entrée `custom` ajoutée après coup, compaction automatique — on
   * remonte la branche pour retrouver le DERNIER message assistant dont le
   * contenu est EXACTEMENT celui qui est affiché. Aucune correspondance ⇒
   * `undefined` (jamais d'identifiant approximatif : une réaction sur le mauvais
   * message apprendrait au modèle le contraire).
   */
  function resolveAssistantEntryId(
    record: SessionRecord,
    run: RunItem,
  ): string | undefined {
    const expected = run.lastAssistantText ?? run.assistantEntry?.text;
    if (expected === undefined) return undefined;
    const manager = record.session.sessionManager;
    const matchOf = (raw: unknown): string | undefined => {
      if (!raw || typeof raw !== "object") return undefined;
      const entry = raw as { type?: unknown; id?: unknown; message?: unknown };
      if (entry.type !== "message" || typeof entry.id !== "string") {
        return undefined;
      }
      const message = entry.message as RawAgentMessage | undefined;
      if (!message || message.role !== "assistant") return undefined;
      return contentTextFromMessage(message) === expected ? entry.id : undefined;
    };
    try {
      const fromLeaf = matchOf(manager.getLeafEntry());
      if (fromLeaf) return fromLeaf;
      const branch: readonly unknown[] = manager.getBranch();
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const id = matchOf(branch[index]);
        if (id) return id;
      }
    } catch (error) {
      logger.warn("pi.run.entry_id.failed", {
        session_id: record.sessionId,
        run_id: run.runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    return undefined;
  }

  /**
   * Persiste les statistiques d'exécution du run dans le JSONL de session, sous
   * forme d'une entrée `custom` (`yuki.run_metrics`) ENFANT (`parentId`) de
   * l'entrée de message assistant que le SDK vient d'écrire.
   *
   * ⚠️ GARDE D'ÉPHÉMÉRITÉ — on n'écrit QUE si un message assistant a été
   * RÉELLEMENT persisté par ce run :
   *   - `reason === "done"` (pas d'erreur, pas d'abandon) ;
   *   - `run.assistantEntry` existe (le run a produit un contenu d'affichage) ;
   *   - le dernier enfant de la branche est BIEN ce message assistant, avec le
   *     même texte que celui affiché. Sinon l'entrée serait ORPHELINE (une
   *     métrique sans message) : on n'écrit rien.
   *
   * Le `data` ne contient QUE des NOMBRES (`ttftMs`, `totalMs`, `tokensOut`) :
   * jamais le prompt, jamais de texte. Un échec d'écriture est journalisé et
   * n'interrompt JAMAIS le run.
   */
  function persistRunMetrics(
    record: SessionRecord,
    run: RunItem,
    reason: RunFinishReason,
    summary: RunSummary,
  ): void {
    if (reason !== "done") return;
    const assistant = run.assistantEntry;
    if (!assistant) return;
    try {
      const manager = record.session.sessionManager;
      const leaf = manager.getLeafEntry() as
        | { type?: unknown; id?: unknown; message?: unknown }
        | undefined;
      if (!leaf || leaf.type !== "message") return;
      const message = leaf.message as RawAgentMessage | undefined;
      if (!message || message.role !== "assistant") return;
      // Le message au bout de la branche DOIT être celui de ce run : on compare
      // le contenu autoritatif au DERNIER message persisté du run (jamais au
      // texte d'affichage FUSIONNÉ, qui peut concaténer plusieurs messages). Une
      // divergence (message antérieur, réponse vide, extension) ⇒ on n'écrit
      // rien plutôt qu'une métrique orpheline.
      const expected = run.lastAssistantText ?? assistant.text;
      if (contentTextFromMessage(message) !== expected) return;
      if (!Number.isFinite(summary.totalMs)) return;
      const data: RunMetrics = { totalMs: summary.totalMs };
      if (summary.ttftMs !== undefined && Number.isFinite(summary.ttftMs)) {
        data.ttftMs = summary.ttftMs;
      }
      if (summary.tokensOut !== undefined && Number.isFinite(summary.tokensOut)) {
        data.tokensOut = summary.tokensOut;
      }
      manager.appendCustomEntry(RUN_METRICS_CUSTOM_TYPE, data);
      // Le miroir en mémoire porte les mêmes statistiques : un snapshot de la
      // session COURANTE les affiche sans attendre un rechargement.
      assistant.metrics = data;
    } catch (error) {
      logger.warn("pi.run.metrics.persist.failed", {
        session_id: record.sessionId,
        run_id: run.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Persiste l'ACCUSÉ DE RÉCEPTION du run dans le JSONL de session, sous forme
   * d'une entrée `custom` (`yuki.run_ack`) rattachée à la même chaîne que les
   * statistiques (message assistant → métriques → accusé).
   *
   * ⚠️ POURQUOI PERSISTER : sans cela, l'accusé n'existerait que dans la trame
   * de contrôle éphémère. Au rechargement, la bulle de réponse reviendrait
   * VIDE — c'est exactement le défaut signalé (« on croit que Yuki n'a rien
   * répondu »).
   *
   * ⚠️ Ce qui est écrit est `{tool, text}` : le texte est celui que le MODÈLE a
   * écrit (à la virgule près), sinon celui du repli. Il faut le conserver, sinon
   * un rechargement afficherait une phrase différente de celle qui a été dite.
   * Le SDK Pi retire les entrées `custom` du contexte du modèle
   * (`sessionEntryToContextMessages` renvoie `[]`) : l'accusé persisté n'est donc
   * jamais relu comme une parole de Yuki, et le moteur TTS ne lit que les `delta`
   * de contenu (un accusé n'en est jamais un).
   *
   * Garde : on n'écrit QUE si le message assistant de ce run a été identifié
   * dans la branche (`assistantEntry.id`), pour ne jamais produire une entrée
   * orpheline rattachable au mauvais message.
   */
  function persistRunAck(record: SessionRecord, run: RunItem): void {
    const assistant = run.assistantEntry;
    const ack = run.ack;
    if (!assistant || !ack || assistant.id === undefined) return;
    try {
      record.session.sessionManager.appendCustomEntry(RUN_ACK_CUSTOM_TYPE, {
        tool: ack.tool,
        text: ack.text,
      });
      // ⚠️ Le miroir en mémoire n'a RIEN à compléter : l'accusé a SA PROPRE entrée
      // de transcript (donc sa propre bulle), poussée au moment de la décision. La
      // reporter ici le remettrait dans la réponse (deux bulles pour lui).
    } catch (error) {
      logger.warn("pi.run.ack.persist.failed", {
        session_id: record.sessionId,
        run_id: run.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function startRun(record: SessionRecord, run: RunItem): Promise<void> {
    record.currentRun = run;
    record.activeRunId = run.runId;
    record.state = "streaming";
    // ⚠️ DRAIN GROUPÉ DES SOURCES — au DÉBUT du tour, JAMAIS pendant.
    // Les notifications en attente (messages `stocker`, ou `lancer` qui n'ont pas
    // pu partir) sont fusionnées en UN SEUL bloc `<sources>` préfixé au prompt de
    // CE tour : un unique envoi, donc aucune rafale de tours (protection TTFT).
    // Le bloc n'entre PAS dans la bulle (préfixé à `storedText` seulement) et il
    // est retiré du transcript relu (`stripSourcesBlock`).
    const drained = options.sources?.takePending(run.runId);
    if (drained !== undefined && drained !== "") {
      run.storedText = `${drained}\n\n${run.storedText}`;
      logger.info("pi.run.sources.drained", {
        session_id: record.sessionId,
        run_id: run.runId,
        chars: drained.length,
      });
    }
    // Un prompt synthétique (report de job, résultat de commande validée) ne
    // doit pas produire de bulle utilisateur dans le transcript de l'UI.
    if (!isSyntheticOrigin(run.origin) && !run.transcriptPushed) {
      record.transcript.push({
        role: "user",
        // ⚠️ Les blocs `<fichiers>` et `<sources>` sont du matériau de PROMPT
        // (données bornées) : ils n'ont rien à faire dans la bulle. Les marqueurs
        // `[fichier] …`, eux, restent : ce sont eux qui portent les cartes
        // cliquables.
        text: stripSourcesBlock(stripFilesBlock(run.text)),
        timestamp: run.sentAt,
      });
      run.transcriptPushed = true;
    } else if (run.origin === ORIGIN_RECAP && !run.transcriptPushed) {
      // ⚠️ RÉCAPITULATIF GÉNÉRÉ : il ne produit PAS de bulle utilisateur, mais il
      // doit être VISIBLE dans la nouvelle conversation. On pousse un bloc dédié
      // (`role: "recap"`) portant le corps VERBATIM et la référence à l'origine.
      const parsed = parseRecapPrompt(run.storedText ?? run.text);
      if (parsed) {
        record.transcript.push({
          role: "recap",
          text: parsed.recap,
          timestamp: run.sentAt,
          ...(parsed.originTitle ? { origin: parsed.originTitle } : {}),
          ...(parsed.subject ? { subject: parsed.subject } : {}),
        });
      }
      run.transcriptPushed = true;
    }
    runContext.set({ sessionId: record.sessionId, runId: run.runId });
    emitEvent({
      type: "state",
      sessionId: record.sessionId,
      state: "streaming",
      activeRunId: run.runId,
    });

    try {
      // Modèle à jour pour CE run : un changement de modèle (apply: hot) prend
      // effet ICI, entre deux runs — sans jamais interrompre le run précédent.
      // Condition SYNCHRONE : aucun surcoût quand rien n'a changé.
      if (needsModelSwitch(record)) {
        await ensureRecordModel(record);
      }
      const images = sdkImages(run.images);
      await record.session.prompt(run.storedText, {
        expandPromptTemplates: false,
        // ⚠️ Les IMAGES du message utilisateur partent ICI : sans cette option,
        // le SDK n'attache aucune partie image et le modèle ne voit rien.
        ...(images !== undefined ? { images } : {}),
        preflightResult: (accepted: boolean) => {
          if (accepted) {
            run.instrumentation.markStage(PHASE.promptAccepted);
          }
        },
      });
    } catch (error) {
      const piError = toPiHostError(error, {
        runId: run.runId,
        sessionId: record.sessionId,
        logger,
      });
      // Cause BRUTE du SDK/du fournisseur : `toPiHostError` la conserve dans
      // `cause` sous forme d'objet `Error`. On la remonte (assainie) car c'est
      // elle qui rend l'échec diagnosticable.
      const rawCause = sanitizedCause(piError.cause);
      // Un prompt qui rejette À CAUSE d'un abort doit être normalisé en
      // `run_finished(reason:"abort")`, jamais en erreur (spec Lot 1).
      if (run.abortRequested || piError.code === "PI_ABORTED") {
        logger.debug("pi.prompt.aborted", {
          session_id: record.sessionId,
          run_id: run.runId,
        });
        run.sawAbort = true;
        finalizeRun(record, run, "abort");
        return;
      }
      logger.warn("pi.prompt.rejected", {
        session_id: record.sessionId,
        run_id: run.runId,
        code: piError.code,
        ...(rawCause ? { error: rawCause } : {}),
      });
      run.sawError = true;
      // Message d'affichage UTILE : la cause brute du SDK est mappée en français
      // (crédit/auth/débit/indisponibilité) ; à défaut, le message de façade.
      run.rawError = rawCause ?? piError.message;
      run.errorMessage = rawCause
        ? describeModelError(rawCause)
        : piError.message;
      finalizeRun(record, run, "error");
      return;
    }

    if (run.sawError && !run.errorMessage) {
      // Erreur signalée par le flux SDK sans message exploitable : on dit ce
      // qu'on SAIT (le modèle n'a rien produit), sans inventer de cause.
      run.errorMessage = describeModelError(run.rawError);
    }

    const reason: RunFinishReason =
      run.abortRequested || run.sawAbort
        ? "abort"
        : run.sawError
          ? "error"
          : "done";
    finalizeRun(record, run, reason);
  }

  /**
   * STEER UTILISATEUR — injecte un message DÉJÀ versé au transcript dans le run
   * EN COURS (`session.steer`). Le message est un VRAI échange : il est affiché
   * (bulle client), transcripté (fait par l'appelant) et persisté par le SDK (donc
   * mémorisable). Il n'est JAMAIS envoyé au TTS et n'ouvre pas de nouveau run.
   *
   * ⚠️ En cas d'échec (run terminé entre-temps), le message repasse en tour
   * normal : il n'est jamais perdu (et jamais dupliqué dans le transcript, grâce
   * à `run.transcriptPushed`).
   */
  async function steerRun(record: SessionRecord, run: RunItem): Promise<void> {
    try {
      // ⚠️ Une image envoyée PENDANT un run part avec l'injection : `steer`
      // accepte les mêmes `ImageContent` que `prompt` (`undefined` = texte seul).
      await record.session.steer(run.storedText, sdkImages(run.images));
    } catch (error) {
      const piError = toPiHostError(error, {
        runId: run.runId,
        sessionId: record.sessionId,
        logger,
      });
      logger.warn("pi.steer.rejected", {
        session_id: record.sessionId,
        run_id: run.runId,
        code: piError.code,
      });
      if (record.currentRun) {
        // Un run tourne encore : on remet le message en file derrière lui.
        record.queue.push(run);
        return;
      }
      void startRun(record, run);
    }
  }

  /**
   * Session du REGISTRE pour `sessionId`. Sans identifiant, la session
   * FOCALISÉE. ⚠️ E0 : plus de repli silencieux sur la session courante quand
   * un identifiant inconnu est fourni (sinon un `abort` viserait le mauvais
   * fil) — un identifiant inconnu est simplement introuvable.
   */
  function recordFor(sessionId?: string): SessionRecord | undefined {
    if (sessionId) {
      return sessions.get(sessionId);
    }
    return currentRecord;
  }

  /** Résumé de la session COURANTE (même si son fichier n'est pas encore écrit). */
  function currentSessionSummary(record: SessionRecord): SessionInfo {
    let name: string | undefined;
    try {
      name = record.session.sessionManager.getSessionName();
    } catch {
      name = undefined;
    }
    const firstUser = record.transcript.find((entry) => entry.role === "user")?.text;
    const sessionFile = record.session.sessionManager.getSessionFile();
    return {
      sessionId: record.sessionId,
      ...(sessionFile ? { sessionFile } : {}),
      ...(name ? { name } : {}),
      title: titleFrom(name, firstUser),
      cwd: paths.cwd,
      updatedAt: new Date().toISOString(),
      messageCount: record.transcript.length,
      ...(firstUser ? { firstMessage: firstUser } : {}),
    };
  }

  /**
   * Messages d'une session (rôle + horodatage + texte), dans l'ORDRE du fichier.
   * Le repère temporel `[horodatage] …` du message utilisateur est RETIRÉ (c'est
   * une métadonnée : l'horodatage de l'entrée la porte déjà).
   */
  function messagesFromEntries(entries: readonly unknown[]): ArchivedMessage[] {
    const messages: ArchivedMessage[] = [];
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as { type?: unknown; message?: unknown; timestamp?: unknown };
      if (entry.type !== "message") continue;
      const message = entry.message as RawAgentMessage | undefined;
      if (!message || typeof message !== "object") continue;
      const role = message.role;
      if (role !== "user" && role !== "assistant") continue;
      const rawText = contentTextFromMessage(message);
      // ⚠️ Les blocs `<fichiers>` et `<sources>` sont retirés : c'est du matériau
      // de PROMPT (données bornées transmises au modèle), pas le message de
      // l'utilisateur. Sans ce retrait, l'archive et la MÉMOIRE mémoriseraient le
      // contenu des fichiers et des notifications.
      const text =
        role === "user"
          ? stripSourcesBlock(stripFilesBlock(stripTimestampPrefix(rawText)))
          : rawText;
      if (text.trim().length === 0) continue;
      const at =
        typeof entry.timestamp === "string" && entry.timestamp.length > 0
          ? entry.timestamp
          : new Date(messageTimestamp(message) ?? Date.now()).toISOString();
      messages.push({ at, role, text });
    }
    return messages;
  }

  /**
   * Relit une conversation AVANT son déplacement : messages complets + titre.
   * ⚠️ LECTURE SEULE et JAMAIS fatale : une erreur (fichier illisible, session
   * disparue) renvoie `null` et n'empêche JAMAIS la mise de côté.
   *
   * ⚠️ Lecture du JSONL par `SessionManager.open` quand la session n'est pas
   * vivante : la conversation est complète (le journal est append-only, la
   * compaction n'efface rien).
   */
  function captureConversation(
    sessionId: string,
    live: SessionRecord | undefined,
    file: string | undefined,
  ): ArchivedConversation | null {
    try {
      const manager = live
        ? live.session.sessionManager
        : file && existsSync(file)
          ? SessionManager.open(file, paths.sessionsDir, paths.cwd)
          : undefined;
      if (!manager) return null;
      let name: string | undefined;
      try {
        name = manager.getSessionName();
      } catch {
        name = undefined;
      }
      const messages = messagesFromEntries(manager.getEntries());
      const firstUser = messages.find((message) => message.role === "user")?.text;
      return {
        v: 1,
        id: sessionId,
        title: titleFrom(name, firstUser),
        archivedAt: new Date().toISOString(),
        messages,
      };
    } catch (error) {
      logger.warn("pi.session.set_aside.capture.failed", {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Travail d'ARRIÈRE-PLAN après une mise de côté réussie :
   *  1. ARCHIVE la conversation ENTIÈRE (`options.conversationArchive`) — une
   *     donnée, jamais injectée dans le prompt ;
   *  2. PASSE DE MÉMOIRE silencieuse sur la conversation entière
   *     (`MemoryPort.onSessionSetAside`), mêmes règles que la consolidation.
   *
   * ⚠️ Appelé SANS `await` par `setAsideSession` : la mise de côté est immédiate.
   * ⚠️ IDEMPOTENT : si la conversation est DÉJÀ archivée, ni réécriture ni
   * nouvelle passe (sinon chaque mise de côté réécrirait tout).
   * ⚠️ Toute erreur est journalisée, jamais propagée.
   */
  async function afterSetAside(conversation: ArchivedConversation): Promise<void> {
    const archive = options.conversationArchive;
    try {
      if (archive) {
        const result = archive.archiveConversation(conversation);
        logger.info("pi.session.set_aside.archived", {
          session_id: conversation.id,
          messages: result.messages,
          created: result.archived,
          path: result.path,
        });
        if (!result.archived) {
          // Déjà archivée ⇒ ne PAS relancer la passe (idempotence).
          logger.info("pi.session.set_aside.skipped", {
            session_id: conversation.id,
            reason: "already_archived",
          });
          return;
        }
      }
      options.memory?.onSessionSetAside?.({
        sessionId: conversation.id,
        title: conversation.title,
        messages: conversation.messages,
      });
    } catch (error) {
      // ⚠️ « Échec silencieux » : l'utilisateur ne voit RIEN (voulu), les journaux
      // le montrent. La conversation reste mise de côté et archivée.
      logger.warn("pi.session.set_aside.backfill.failed", {
        session_id: conversation.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * PASSE DE REMPLISSAGE DE MÉMOIRE exécutée AVANT une compaction forcée.
   *
   * ⚠️ ATTENDUE (contrairement à la mise de côté) : l'utilisateur a demandé que
   * la mémoire soit remplie AVANT la compression, et l'ordre doit être PROUVÉ.
   * ⚠️ ÉCHEC NON BLOQUANT : on renvoie `reason: "failed"` — la compaction aura
   * quand même lieu, et l'interface le dira (jamais un succès fabriqué).
   */
  async function runMemoryPassBeforeCompact(
    sessionId: string,
    captured: ArchivedConversation | null,
    onProgress: ((part: number, parts: number) => void) | undefined,
  ): Promise<CompactOutcome["memory"]> {
    const none = (reason: string, error?: string): CompactOutcome["memory"] => ({
      ran: false,
      reason,
      ...(error !== undefined ? { error } : {}),
      added: 0,
      updated: 0,
      removed: 0,
      skipped: 0,
      chunks: 0,
    });
    const port = options.memory;
    if (!port?.onSessionCompact) return none("unsupported");
    // Conversation illisible (fichier disparu, JSONL corrompu) : rien à relire.
    if (!captured) return none("unreadable");
    logger.info("pi.session.compact.memory.begin", {
      session_id: sessionId,
      messages: captured.messages.length,
    });
    try {
      const result = await port.onSessionCompact({
        sessionId,
        title: captured.title,
        messages: captured.messages,
        ...(onProgress ? { onProgress } : {}),
      });
      logger.info("pi.session.compact.memory.done", {
        session_id: sessionId,
        ran: result.ran,
        reason: result.reason ?? null,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        skipped: result.skipped,
        chunks: result.chunks,
      });
      return {
        ran: result.ran,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        skipped: result.skipped,
        chunks: result.chunks,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("pi.session.compact.memory.failed", {
        session_id: sessionId,
        error: message,
      });
      return none("failed", message);
    }
  }

  /**
   * Traduit l'échec BRUT de la compaction SDK en `PiHostError` franche.
   * ⚠️ Aucun message anglais du SDK ne sort d'ici, et aucun échec n'est maquillé
   * en succès : « trop court », « déjà compacté », « interrompu », « pas de
   * modèle » et « échec du modèle » sont des situations DIFFÉRENTES.
   */
  function compactFailure(error: unknown, sessionId: string): PiHostError {
    if (error instanceof PiHostError) return error;
    const raw = error instanceof Error ? error.message : String(error);
    const prefixed = raw.match(/compaction failed:\s*(.+)$/i);
    const detail = (prefixed?.[1] ?? raw).trim();
    const make = (code: PiHostError["code"], message: string): PiHostError =>
      new PiHostError(code, message, { cause: error, sessionId });
    if (/already compacted/i.test(detail)) {
      return make(
        "PI_SESSION_ERROR",
        "Cette conversation vient d'être compactée : il n'y a rien de plus à compacter.",
      );
    }
    if (/nothing to compact|too small/i.test(detail)) {
      return make(
        "PI_SESSION_ERROR",
        "Conversation trop courte : il n'y a pas assez d'échanges à résumer.",
      );
    }
    if (/cancel|abort/i.test(detail)) {
      return make("PI_ABORTED", "La compaction a été interrompue.");
    }
    if (/no model|no api key|not authenticated|authentication failed/i.test(detail)) {
      return make(
        "LLM_UNAVAILABLE",
        "Aucun modèle utilisable : la compaction nécessite un appel au modèle.",
      );
    }
    const clean = sanitizeErrorText(detail).trim();
    return make(
      "PI_SESSION_ERROR",
      `La compaction a échoué${clean.length > 0 ? ` : ${clean}` : "."}`,
    );
  }

  async function doStart(): Promise<void> {
    restoreEnv = applyPiEnvironment(paths);
    ensurePiLayout(paths);
    seedSettingsFile(paths, logger);
    if (options.modelsConfig !== undefined) {
      writeModelsFile(paths, options.modelsConfig, logger);
    }

    settingsManager = SettingsManager.create(paths.cwd, paths.agentDir);
    modelRuntime = await getSharedModelRuntime({
      authPath: join(paths.agentDir, "auth.json"),
      modelsPath: paths.modelsPath,
    });

    if (options.model) {
      resolvedModel = resolveSdkModel(modelRuntime, options.model);
      if (!resolvedModel) {
        logger.warn("pi.model.unresolved", { model: options.model });
      } else {
        resolvedThinking = resolveSdkThinking(modelRuntime, options.model);
      }
    }
    if (options.thinking) {
      resolvedThinking = options.thinking;
    }

    const existing = await SessionManager.list(
      paths.cwd,
      paths.sessionsDir,
    ).catch(() => []);

    customTools = [
      ...((options.customTools ?? []) as readonly ToolDefinition[]),
    ];
    if (options.delegation) {
      customTools.push(
        ...createDelegateTools({
          service: options.delegation,
          tracker: runContext,
        }),
      );
    }
    if (options.execution) {
      // Lot 4, B6bis : outil d'exécution déléguée (`run_command`). Le garde-fou
      // par agent (D118) est appliqué côté Yuki AVANT l'envoi.
      customTools.push(...createExecutionTools(options.execution));
    }
    if (options.directory) {
      // Lot 4 (extension) : outils de CONSULTATION des agents (`lister_agents`,
      // `etat_agent`), en LECTURE SEULE. Actifs même quand l'exécution est
      // désactivée : consulter n'est pas exécuter.
      customTools.push(...createAgentDirectoryTools(options.directory));
    }
    if (options.screenshots) {
      // Lot 4 (extension) : capture d'écran déléguée (`capturer_ecran`). Le
      // garde-fou par agent est appliqué côté Yuki, comme pour `run_command`.
      customTools.push(...createScreenshotTool(options.screenshots));
    }
    if (options.secrets) {
      // Coffre de secrets (extension) : outil de CONSULTATION `lister_secrets`
      // (LECTURE SEULE, NOMS seulement). Indépendant de l'exécution.
      customTools.push(...createSecretTools(options.secrets));
    }
    if (options.secretRequests) {
      // DEMANDE de secret (`demander_secret`) : ouvre une fenêtre de saisie DANS
      // la conversation. La valeur va du navigateur au serveur SANS passer par le
      // modèle. ⚠️ RÉSERVÉ au léger (le lourd n'a pas ce port).
      customTools.push(...createSecretRequestTool(options.secretRequests));
    }
    if (options.heritage) {
      // Lot 13 : outil de CONSULTATION de l'archive « vie antérieure » (LECTURE
      // SEULE). L'archive n'est jamais injectée ; on la consulte à la demande.
      customTools.push(...createHeritageTools(options.heritage));
    }
    if (options.consignes) {
      // ⚠️ CONSIGNES DURABLES : quatre outils d'ÉCRITURE DIRECTE
      // (`memoriser_consigne`, `ajouter_fait`, `lister_consignes`,
      // `oublier_consigne`). Le port porte LE fichier du bot : aucun outil ne
      // peut viser celui d'un autre. L'humain voit et supprime tout depuis la
      // page du bot (et le fichier reste éditable à la main).
      customTools.push(...createConsignesTools(options.consignes));
    }
    if (options.outilsMcp) {
      // ⚠️ OUTILS MCP (lot 3) : une définition par outil DÉCOUVERT AU DÉMARRAGE
      // (`mcp_<serveur>_<outil>`), schéma et description repris du serveur. La
      // liste est FIGÉE : aucune découverte n'a lieu pendant un tour. Un outil
      // n'est réellement exposé que si l'allowlist du bot le contient (le SDK
      // filtre `customTools` par les noms autorisés) — et elle ne le contient
      // que si la capacité `mcp` est ouverte.
      customTools.push(...createMcpTools(options.outilsMcp));
    }
    if (options.agentsMcp && options.agentsMcp.length > 0) {
      // ⚠️ SERVEURS MCP EN « AGENT DÉDIÉ » : UNE définition par serveur
      // (`agent_mcp_<serveur>`). Les N outils de ces serveurs ne sont NI dans
      // `outilsMcp` (donc pas de définition ici) NI dans l'allowlist du bot : ils
      // vivent dans la session éphémère du sous-agent (`mcp-agent-worker.ts`).
      customTools.push(...createAgentMcpTools(options.agentsMcp));
    }
    if (options.conversationArchive) {
      // Archive des conversations MISES DE CÔTÉ : RECHERCHE PLEIN TEXTE en
      // LECTURE SEULE, utilisable UNIQUEMENT sur demande explicite de
      // l'utilisateur (voir la description de l'outil). Aucune extension :
      // l'archive n'est JAMAIS injectée dans le prompt.
      customTools.push(...createConversationArchiveTools(options.conversationArchive));
    }
    if (options.librarian) {
      // Libraire de Pi-Web : recherche documentaire + web, bibliothèque, relecture
      // et archivage EN TÂCHE DE FOND (rend la main immédiatement). ⚠️ Aucun outil
      // ne va chercher une page web : tout passe par le libraire.
      customTools.push(
        ...createLibrarianTools({
          ...options.librarian,
          // ⚠️ CAPACITÉ VISION relue à CHAQUE appel (le modèle peut changer à
          // chaud) : sans « image » dans `input`, la capture n'est pas jointe et
          // le motif est écrit dans le résultat.
          receivesImages: conversationReceivesImages,
        }),
      );
    }
    if (options.files) {
      // FICHIERS : `envoyer_fichier` rend CLIQUABLE et TÉLÉCHARGEABLE un fichier
      // DÉJÀ présent dans la conversation. Aucun accès disque n'est ouvert au
      // modèle : l'outil ne connaît que les fichiers rattachés à ce fil.
      customTools.push(...createSendFileTools(options.files));
    }
    // ⚠️ ENVOI DE MESSAGE (`envoyer_message`, 2026-11-04) : Yuki répond en PLUSIEURS
    // messages SUCCESSIFS, publiés PENDANT son tour — sans minuteur, sans second tour.
    // ⚠️ En LOCAL l'outil existe AUSSI, et c'est nécessaire : le fil « Déclencheurs »
    // EST une session locale (le déclencheur silencieux réveille le host,
    // `src/sources/service.ts`), et l'interface affiche un message par bulle. Sans lui,
    // une réponse étalée y serait impossible.
    // ⚠️ UN SEUL chemin d'écriture : `publierDansSession` — le MÊME que le résultat d'un
    // déclencheur planifié (`PiHost.publierMessage`), donc même persistance, mêmes
    // trames, même ordre. Aucune file supplémentaire (le host écrit dans SA session).
    customTools.push(
      ...createSendMessageTools({
        envoyer: async ({ texte, sessionId }): Promise<MessageSendOutcome> => {
          const record = recordFor(sessionId);
          if (!record) {
            return {
              ok: false,
              raison:
                "Aucune conversation courante n'est identifiée : rien n'a été publié.",
            };
          }
          try {
            publierDansSession(record, texte);
          } catch (error) {
            return {
              ok: false,
              raison: error instanceof Error ? error.message : String(error),
            };
          }
          // ⚠️ Aucune borne de plateforme en local : le message est stocké tel quel.
          return { ok: true, tronque: false };
        },
        // ⚠️ CLÉ DU TOUR (plafond de 20 messages) : en local, ces outils sont partagés
        // par TOUTES les conversations (`createPiHost` ne les construit qu'une fois).
        // Sans cette clé, le plafond serait « 20 messages pour la vie du processus ».
        tour: (sessionId) => {
          const record = recordFor(sessionId);
          if (!record) return undefined;
          return `${record.sessionId}:${record.currentRun?.runId ?? "idle"}`;
        },
      }),
    );
    // ⚠️ ENVOI PROGRAMMÉ (`programmer_envoi`, lot 28) : « poste cette image à 16h10 ».
    // En LOCAL l'outil existe aussi — c'est le fil d'où la demande est faite, donc la
    // cible par défaut. Une cible LOCALE ne porte que du TEXTE (aucun port de fichier
    // dans une session locale) : demander des pièces jointes y est refusé par le port.
    if (options.envoisProgrammes) {
      customTools.push(
        ...createScheduledSendTools(options.envoisProgrammes, {
          // La session de l'outil : elle change à chaque appel (le host partage ses
          // outils entre TOUTES les conversations, `createPiHost`).
          conversation: (ctx) => {
            const session = ctx === undefined ? undefined : sessionIdOfContext(ctx);
            return session === undefined ? {} : { session };
          },
        }),
      );
    }
    // ⚠️ TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : « à 8 h, résume-moi le journal ».
    // ⚠️ EN LOCAL SEULEMENT : le résultat est publié dans la conversation demandeuse, qui
    // est une SESSION locale. Un run de CANAL n'a pas de session de ce type — l'outil n'y
    // est donc pas construit, plutôt que de promettre une destination qui n'existe pas.
    if (options.planifierTache) {
      customTools.push(
        ...createPlanifierTacheTools(options.planifierTache, {
          // La session de l'outil change à chaque appel (le host partage ses outils
          // entre TOUTES les conversations, `createPiHost`).
          conversation: (ctx) => {
            const session = ctx === undefined ? undefined : sessionIdOfContext(ctx);
            return session === undefined ? {} : { session };
          },
        }),
      );
    }
    if (options.images) {
      // IMAGES : `generer_image` décrit une SCÈNE (texte libre, sans style), le
      // générateur choisit le workflow par proximité, l'image revient AU MODÈLE
      // (elle la voit, peut régénérer) et s'affiche dans le fil (same-origin).
      // ⚠️ `consulter_workflow` (outil SÉPARÉ) sert les CONSIGNES D'ÉCRITURE du
      // workflow retenu : elles ne passent JAMAIS par le prompt système (trop
      // lourd à chaque tour) ni par la scène — uniquement par cet outil.
      customTools.push(
        ...createImageTools({
          generate: options.images.generator.generate,
          workflows: options.images.workflows,
          logger,
          // ⚠️ MÊME capacité : une image générée n'est jointe que si le modèle
          // la reçoit (sinon le SDK met « (tool image omitted…) » et le modèle
          // croirait l'avoir jugée).
          receivesImages: conversationReceivesImages,
          ...(options.images.onImage ? { onImage: options.images.onImage } : {}),
          // ⚠️ COPIE dans le store des FICHIERS : c'est elle qui rend l'image
          // listable, lisible et transférable (lister → lire → déposer).
          ...(options.images.archive ? { archive: options.images.archive } : {}),
          ...(options.images.onImageFinalPrompt
            ? { onImageFinalPrompt: options.images.onImageFinalPrompt }
            : {}),
        }),
      );
    }

    // Extensions INLINE, dans l'ORDRE D'APPLICATION voulu du prompt du tour :
    // CONSIGNES DURABLES du bot (insérées après la personnalité) → RÈGLES
    // (règles communes, en dernier et prioritaires) → MÉMOIRE → ANNUAIRE des
    // agents → HERITAGE (voir `buildInlineExtensions`, verrouillé par un test
    // d'ordre). Rejoué à l'identique pour CHAQUE runtime : chaque
    // conversation applique l'ordre verrouillé.
    extensionFactories = buildInlineExtensions(options);
    // ⚠️ CONSIGNE D'ACCUSÉ DE RÉCEPTION (ton de Yuki) : ENREGISTRÉE TOUJOURS, même
    // sans délégation — générer une image et envoyer une commande sont aussi des
    // actions longues. Sans elle, le modèle part droit à l'outil et c'est le
    // repli en dur qui parle (mécanique, répétitif).
    extensionFactories = [...extensionFactories, createAckExtensionFactory()];
    if (options.delegation) {
      // ⚠️ RELAIS + jobs EN COURS (parité Pi-Web) : consigne FERME « l'utilisateur
      // ne parle qu'à toi » + liste des jobs de CETTE conversation, injectées dans
      // le prompt du léger à chaque tour (mécanisme NON PERSISTÉ, comme la
      // mémoire). Sans la liste, l'orchestrateur ne saurait pas QUOI relayer.
      extensionFactories = [
        ...extensionFactories,
        createDelegationExtensionFactory({ activeJobs: activeJobsFor, logger }),
      ];
    }

    // Session initiale : la plus récente si elle existe, sinon une neuve.
    const sessionManager =
      existing.length > 0
        ? SessionManager.continueRecent(paths.cwd, paths.sessionsDir)
        : SessionManager.create(paths.cwd, paths.sessionsDir);
    // Abonnement posé IMMÉDIATEMENT, avant tout prompt.
    currentRecord = attachRecord(await createRuntimeFor(sessionManager));
    // Relaye les événements de la couche délégation sur le bus de la façade.
    unsubscribeExternal = options.eventSource?.subscribe((event) => {
      emitEvent(event);
      scheduleWaitingRefresh(event);
    });
    ready = true;
    logger.info("pi.ready", {
      cwd: paths.cwd,
      agent_dir: paths.agentDir,
      sessions_dir: paths.sessionsDir,
      session_id: currentRecord.sessionId,
      model: options.model ?? null,
      // ⚠️ LOT 36 (L3-d) : un host par bot ⇒ le journal doit DIRE lequel. Absent
      // (host nu, tests) ⇒ `null`, comme avant ce morceau.
      bot: options.botId ?? null,
      tools: options.tools ? [...options.tools] : null,
      delegation: Boolean(options.delegation),
      llm_available: llmAvailable(),
    });
  }

  /**
   * Fabrique le runtime d'UNE conversation persistante (fichier-backed).
   *
   * ⚠️ C'est la VARIANTE PERSISTANTE de `createEphemeralSession` : au lieu d'un
   * `SessionManager.inMemory`, le `SessionManager` fourni EST le fichier JSONL
   * de la conversation, et les extensions INLINE (règles → personnalité →
   * mémoire → annuaire → héritage) sont ré-appliquées à CHAQUE runtime. Chaque
   * conversation vivante possède donc SON `AgentSessionRuntime` — donc SES
   * services et SES extensions — condition de l'isolation inter-fils (E0).
   */
  async function createRuntimeFor(
    sessionManager: SessionManager,
  ): Promise<AgentSessionRuntime> {
    if (!settingsManager || !modelRuntime) {
      throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
    }
    return createLightRuntime({
      cwd: paths.cwd,
      agentDir: paths.agentDir,
      settingsManager,
      modelRuntime,
      sessionManager,
      systemPrompt: options.systemPrompt,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
      ...(options.tools ? { tools: options.tools } : {}),
      ...(customTools.length > 0 ? { customTools } : {}),
      ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
    });
  }

  /**
   * Deux « références de modèle » désignent-elles la MÊME cible d'exécution ?
   * On compare AUSSI `baseUrl` : un changement de FOURNISSEUR (`llm.*.baseUrl`,
   * `apply: hot`) garde le même `provider`/`id` mais une URL différente — sans
   * cette comparaison, les sessions existantes conserveraient une capture
   * FIGÉE de l'ancien endpoint (le prochain run partirait vers l'ancien).
   */
  function sameModelRef(
    current: SdkModel | undefined,
    next: SdkModel,
  ): boolean {
    return (
      current !== undefined &&
      current.provider === next.provider &&
      current.id === next.id &&
      current.baseUrl === next.baseUrl
    );
  }

  /**
   * Vrai si ce fil doit changer de modèle ou de niveau de réflexion. PRÉDICAT
   * SYNCHRONE (aucune attente) : permet à `startRun` de ne PAS introduire de
   * microtâche avant l'émission de `run_started` quand rien ne change.
   */
  function needsModelSwitch(record: SessionRecord): boolean {
    if (!resolvedModel) return false;
    if (!sameModelRef(record.session.model, resolvedModel)) return true;
    return Boolean(
      resolvedThinking && record.session.thinkingLevel !== resolvedThinking,
    );
  }

  /**
   * Aligne le modèle (et le niveau de réflexion) d'UNE conversation sur l'état
   * COURANT (`resolvedModel`/`resolvedThinking`). Appelé AU DÉBUT de chaque run :
   * c'est ce qui rend un changement de modèle effectif SANS redémarrage — le
   * prochain run de chaque fil prend le nouveau modèle, sans jamais interrompre
   * un run en vol (on ne touche pas au modèle au milieu d'un tour). Un échec de
   * bascule (clé absente…) est journalisé et NE fait PAS échouer le run : on
   * garde le modèle courant plutôt que de casser la conversation.
   */
  async function ensureRecordModel(record: SessionRecord): Promise<void> {
    if (!resolvedModel) return;
    const current = record.session.model;
    const sameModel = sameModelRef(current, resolvedModel);
    try {
      if (!sameModel) {
        await record.session.setModel(resolvedModel);
        logger.info("pi.model.switched", {
          session_id: record.sessionId,
          model: `${resolvedModel.provider}/${resolvedModel.id}`,
        });
      }
      // `setModel` applique le thinking DÉDUIT du modèle ; la config fait foi.
      if (resolvedThinking && record.session.thinkingLevel !== resolvedThinking) {
        record.session.setThinkingLevel(resolvedThinking);
      }
    } catch (error) {
      logger.warn("pi.model.switch.failed", {
        session_id: record.sessionId,
        model: `${resolvedModel.provider}/${resolvedModel.id}`,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Ouvre une conversation : fabrique son runtime, s'y abonne et l'enregistre
   * dans le REGISTRE. Aucun run n'est TUE : on AJOUTE une session vivante.
   */
  async function openRecord(sessionManager: SessionManager): Promise<SessionRecord> {
    return attachRecord(await createRuntimeFor(sessionManager));
  }

  /** Conversation VIVANTE (au registre) dont le fichier est `sessionFile`. */
  function liveRecordForFile(sessionFile: string): SessionRecord | undefined {
    const target = resolve(sessionFile);
    for (const record of sessions.values()) {
      let file: string | undefined;
      try {
        file = record.session.sessionManager.getSessionFile();
      } catch {
        file = undefined;
      }
      if (file && resolve(file) === target) return record;
    }
    return undefined;
  }

  /**
   * Bascule le FOCUS sur `record` SANS tuer aucun run (E0). Le run des autres
   * conversations continue d'avancer en arrière-plan ; seule la conversation
   * focalisée reste visible pour le client.
   */
  function focus(record: SessionRecord): SessionState {
    currentRecord = record;
    emitEvent({
      type: "state",
      sessionId: record.sessionId,
      state: record.state,
      ...(record.activeRunId ? { activeRunId: record.activeRunId } : {}),
    });
    return buildState(record);
  }

  /**
   * Écrit un message ASSISTANT dans une conversation LOCALE, SANS tour de modèle.
   *
   * ⚠️ UN SEUL chemin d'écriture, partagé par :
   *  - `publierMessage` (résultat d'un déclencheur planifié, lot 26) ;
   *  - l'outil `envoyer_message` (réponse en plusieurs messages successifs, lot 27),
   *    qui publie PENDANT le tour.
   *
   * Ce que fait l'écriture : le message est PERSISTÉ (`appendMessage`, rôle
   * `assistant`, donc relisible et réactivable), versé au transcript, et ANNONCÉ par
   * les trames habituelles (`run_started` → `delta` → `run_finished`, SANS `userText` :
   * ce n'est pas une parole de l'utilisateur). Dupliquer ce corps de fonction aurait
   * fait diverger l'ordre des trames entre les deux appelants.
   *
   * ⚠️ Lève une `PiHostError` si la persistance échoue : l'appelant ne doit JAMAIS
   * croire avoir publié un message que le rechargement ne retrouverait pas.
   */
  function publierDansSession(record: SessionRecord, corps: string): void {
    const at = Date.now();
    let entryId: string | undefined;
    try {
      entryId = record.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: corps }],
      } as unknown as Parameters<typeof record.session.sessionManager.appendMessage>[0]);
    } catch (error) {
      logger.warn("pi.publier.persist_failed", {
        session_id: record.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new PiHostError(
        "PI_SESSION_ERROR",
        `Publication impossible dans cette conversation : ${
          error instanceof Error ? error.message : String(error)
        }`,
        { sessionId: record.sessionId },
      );
    }
    const entry: TranscriptEntry = {
      role: "assistant",
      text: corps,
      timestamp: at,
      ...(typeof entryId === "string" && entryId !== "" ? { id: entryId } : {}),
    };
    record.transcript.push(entry);
    const runId = newRunId();
    emitEvent({ type: "run_started", sessionId: record.sessionId, runId });
    emitEvent({
      type: "delta",
      sessionId: record.sessionId,
      runId,
      channel: "content",
      text: corps,
    });
    emitEvent({
      type: "run_finished",
      sessionId: record.sessionId,
      runId,
      reason: "done",
      ...(entry.id !== undefined ? { entryId: entry.id } : {}),
    });
    logger.info("pi.publier.published", {
      session_id: record.sessionId,
      chars: corps.length,
    });
  }

  const host: PiHost = {
    async start(): Promise<void> {
      if (ready) return;
      if (startPromise) return startPromise;
      startPromise = doStart().catch((error) => {
        startPromise = undefined;
        throw toPiHostError(error, { logger });
      });
      return startPromise;
    },

    isReady(): boolean {
      return ready;
    },

    currentSessionId(): string | undefined {
      return currentRecord?.sessionId;
    },

    async ensureSession(target): Promise<SessionState> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      if (target?.sessionFile) {
        return host.resume(target.sessionFile);
      }
      if (target?.new) {
        return host.newSession();
      }
      if (!currentRecord) {
        return host.continueRecent();
      }
      return buildState(currentRecord);
    },

    async newSession(): Promise<SessionState> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      const record = await openRecord(
        SessionManager.create(paths.cwd, paths.sessionsDir),
      );
      return focus(record);
    },

    async continueRecent(): Promise<SessionState> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      const existing = await SessionManager.list(
        paths.cwd,
        paths.sessionsDir,
      ).catch(() => []);
      const mostRecent = existing[0];
      if (!mostRecent) {
        return host.newSession();
      }
      return host.resume(mostRecent.path);
    },

    async resume(sessionFile: string): Promise<SessionState> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      // Fichier DÉJÀ OUVERT : on se contente de BASCULER LE FOCUS — aucun run
      // n'est tué, aucune session n'est reconstruite (cœur de E0).
      const live = liveRecordForFile(sessionFile);
      if (live) {
        return focus(live);
      }
      let manager: SessionManager;
      try {
        manager = SessionManager.open(sessionFile, paths.sessionsDir, paths.cwd);
      } catch (error) {
        throw toPiHostError(error, { logger });
      }
      const record = await openRecord(manager);
      return focus(record);
    },

    send(sessionId: string, text: string, opts?: SendOptions): RunHandle {
      if (!ready) {
        throw new PiHostError(
          "PI_NOT_READY",
          "Le host Pi n'est pas prêt : start() doit être appelé et l'abonnement posé.",
          { sessionId },
        );
      }
      if (!llmAvailable()) {
        throw new PiHostError(
          "LLM_UNAVAILABLE",
          "Aucun LLM léger configuré : la clé correspondante est absente.",
          { sessionId },
        );
      }
      const record = recordFor(sessionId);
      if (!record) {
        throw new PiHostError("PI_SESSION_ERROR", "Session inconnue.", {
          sessionId,
        });
      }
      // Une session PÉRIMÉE (l'utilisateur a basculé ailleurs) ne doit JAMAIS
      // être ré-acheminée silencieusement vers la session courante : on refuse.
      if (record.sessionId !== sessionId) {
        throw new PiHostError("PI_SESSION_ERROR", "Session inconnue.", {
          sessionId,
        });
      }
      const runId = newRunId();
      const run = makeRunItem(
        runId,
        text,
        record.sessionId,
        logger,
        emitEvent,
        opts ?? {},
      );
      run.instrumentation.markStage(PHASE.sendReceived);

      if (record.currentRun) {
        // ⚠️ DEUX NATURES DE MESSAGE PENDANT UN RUN — NE PAS LES CONFONDRE :
        //
        //  1) Un prompt SYNTHÉTIQUE (report de job, résultat de commande
        //     validée) ne doit JAMAIS interrompre le tour de l'utilisateur : il
        //     reste en FILE et démarrera après la fin du tour (comportement E4).
        //
        //  2) Un VRAI message UTILISATEUR est INJECTÉ dans le run EN COURS
        //     (`session.steer`) : il infléchit le travail immédiatement, sans
        //     attendre la fin du tour. C'est un vrai échange : sa bulle est
        //     affichée (client), il entre dans le transcript (ci-dessous) et
        //     sera persisté par le SDK (donc mémorisable, recharg_able). Il n'est
        //     JAMAIS envoyé au TTS (comportement normal).
        if (isSyntheticOrigin(opts?.origin)) {
          record.queue.push(run);
          return { runId, sessionId: record.sessionId, queued: true };
        }
        // Le transcript reçoit le message À L'INSTANT, comme un vrai message.
        // ⚠️ ORDRE COHÉRENT AVEC LE RENDU CLIENT : le message est placé JUSTE
        // AVANT l'entrée assistant du run en cours (le client insère sa bulle
        // avant le bloc assistant affiché). Sans cela, un steer arrivé APRÈS le
        // premier message assistant du run (fenêtre étroite entre deux
        // messages) se retrouverait APRÈS — le snapshot et le rechargement
        // divergeraient alors du direct.
        const active = record.currentRun;
        const userEntry: TranscriptEntry = {
          role: "user",
          // Même règle que `startRun` : les blocs `<fichiers>` et `<sources>`
          // restent hors de la bulle.
          text: stripSourcesBlock(stripFilesBlock(text)),
          timestamp: run.sentAt,
        };
        const at = active.assistantEntry
          ? record.transcript.indexOf(active.assistantEntry)
          : -1;
        if (at >= 0) record.transcript.splice(at, 0, userEntry);
        else record.transcript.push(userEntry);
        run.transcriptPushed = true;
        // ⚠️ FILET « PAS DE STEER ORPHELIN » : on retient ce message utilisateur
        // pour pouvoir le REJOUER immédiatement s'il n'est pas consommé avant la
        // fin du run (voir `drainOrphanUserSteers`).
        record.pendingUserSteers.push(run);
        void steerRun(record, run);
        return { runId, sessionId: record.sessionId, queued: false };
      }
      void startRun(record, run);
      return { runId, sessionId: record.sessionId, queued: false };
    },

    /**
     * RELANCE du dernier message UTILISATEUR (bouton « Réessayer » de la carte
     * d'erreur du fil).
     *
     * ⚠️ CE N'EST PAS `send` AVEC LE MÊME TEXTE, et c'est tout l'intérêt :
     *   - `send` pousse une NOUVELLE entrée utilisateur dans le transcript ET
     *     dans le JSONL de session (donc le message apparaîtrait DEUX fois après
     *     reconnexion, et deux fois dans le contexte du modèle) ;
     *   - pendant un tour, `send` est en plus INJECTÉ comme consigne (steer) : ce
     *     n'est plus une relance du tout.
     *
     * Le chemin retenu utilise l'API PUBLIQUE du SDK (`navigateTree`) qui fait
     * exactement « revenir avant ce message » : la feuille de la session repasse
     * AVANT le dernier message utilisateur et l'état de l'agent est reconstruit
     * depuis la branche — le tour raté disparaît (message compris), puis on le
     * rejoue avec le MÊME texte STOCKÉ (donc ses blocs `<fichiers>`/`<sources>`)
     * et les MÊMES images. L'historique relu ne contient qu'UNE copie du message.
     *
     * ⚠️ DEUX CAS PARTICULIERS, tous deux FATALS à l'alignement JSONL ↔ miroir :
     *   - `navigateTree` est un NO-OP quand la feuille est DÉJÀ le message visé,
     *     ce qui est la situation d'un prompt REJETÉ sans aucune réponse assistant
     *     (le SDK persiste le message utilisateur avant la boucle d'outils). La
     *     feuille est alors remontée d'un cran EXPLICITEMENT (`rewindLeafBeforeEntry`)
     *     — sinon le JSONL gardait deux entrées `user` pour un seul message ;
     *   - un prompt SYNTHÉTIQUE (report de job, récapitulatif, résultat de
     *     commande) n'est PAS une parole de l'utilisateur : il n'est pas
     *     relançable (sinon il produisait une bulle utilisateur parasite).
     *
     * Gardes : tour au repos (sinon la relance serait une injection), message
     * utilisateur retrouvable et non synthétique, texte non vide. Tout refus est
     * une `PiHostError` (le gateway le dit au client : jamais un clic sans effet).
     */
    async retryLastTurn(sessionId: string, opts?: SendOptions): Promise<RunHandle> {
      if (!ready) {
        throw new PiHostError(
          "PI_NOT_READY",
          "Le host Pi n'est pas prêt : impossible de relancer.",
          { sessionId },
        );
      }
      if (!llmAvailable()) {
        throw new PiHostError(
          "LLM_UNAVAILABLE",
          "Aucun LLM léger configuré : la relance est impossible.",
          { sessionId },
        );
      }
      const record = recordFor(sessionId);
      if (!record || record.sessionId !== sessionId) {
        throw new PiHostError("PI_SESSION_ERROR", "Session inconnue.", { sessionId });
      }
      // ⚠️ Un tour EN COURS ne se relance pas : le message serait injecté dans le
      // tour en cours (consigne) au lieu de le remplacer.
      // LIMITE CONNUE (non corrigée, volontairement) : entre l'événement
      // `agent_settled` du SDK (fin du `finally` de `_runAgentPrompt`) et
      // `finalizeRun` (qui vide `currentRun`), il existe une fenêtre d'un tick où
      // la session du SDK est DÉJÀ au repos alors que `currentRun` est encore
      // posé : la relance est refusée là où `navigateTree` passerait. Élargir la
      // garde est PIRE qu'inutile : si le retry démarrait pendant cette fenêtre,
      // le `finalizeRun` du run précédent (qui s'exécute après la résolution de
      // `session.prompt`) viendrait vider `currentRun` du run RELANCÉ (état
      // corrompu). Mieux vaut un refus bref et honnête.
      if (record.currentRun) {
        throw new PiHostError(
          "PI_PROMPT_REJECTED",
          "Un tour est déjà en cours : la relance partira dès qu'il sera terminé.",
          { sessionId },
        );
      }
      const manager = record.session.sessionManager;
      const branch = manager.getBranch();
      let cible: { id: string; message: RawAgentMessage } | undefined;
      for (let index = branch.length - 1; index >= 0; index -= 1) {
        const entry = branch[index];
        if (!entry || entry.type !== "message") continue;
        const message = entry.message as RawAgentMessage | undefined;
        if (message && message.role === "user") {
          cible = { id: entry.id, message };
          break;
        }
      }
      if (!cible) {
        throw new PiHostError(
          "PI_PROMPT_REJECTED",
          "Aucun message à relancer dans cette conversation.",
          { sessionId },
        );
      }
      const messageCible = cible.message;
      // Texte STOCKÉ du message (préfixe `[horodatage]` compris) : on le rejoue
      // TEL QUEL — c'est exactement ce que le modèle avait lu (fichiers et
      // sources y sont, et ils ne sont donc pas perdus).
      const texteStocke = contentTextFromMessage(messageCible);
      if (texteStocke.trim() === "") {
        throw new PiHostError(
          "PI_PROMPT_REJECTED",
          "Le dernier message ne porte aucun texte à relancer.",
          { sessionId },
        );
      }
      // ⚠️ UN PROMPT SYNTHÉTIQUE N'EST PAS RELANÇABLE : un report de job, un
      // récapitulatif ou un résultat de commande n'est pas une parole de
      // l'utilisateur (aucune bulle). Le relancer créait EXACTEMENT le bug
      // jumeau : une bulle « RAPPORT DE JOB… » visible, horodatée à la relance
      // (donc un texte différent du message d'origine). On refuse, proprement.
      if (isSyntheticUserText(texteStocke)) {
        throw new PiHostError(
          "PI_PROMPT_REJECTED",
          "Le dernier message est un prompt système (rapport de job, récapitulatif) : il ne se relance pas.",
          { sessionId },
        );
      }
      // Même règle pour une origine synthétique DÉCLARÉE par l'appelant : un
      // prompt synthétique ne se rejoue jamais, donc on ne l'accepte pas ici.
      if (isSyntheticOrigin(opts?.origin)) {
        throw new PiHostError(
          "PI_PROMPT_REJECTED",
          "Un prompt synthétique ne se relance pas.",
          { sessionId },
        );
      }
      const images = imagesOfMessage(messageCible);
      const run = makeRunItem(
        newRunId(),
        // `makeRunItem` repose le préfixe d'horodatage : on lui rend le texte
        // SANS celui d'origine (sinon deux repères pour un même message).
        stripTimestampPrefix(texteStocke),
        record.sessionId,
        logger,
        emitEvent,
        {
          ...(opts?.timezone !== undefined ? { timezone: opts.timezone } : {}),
          ...(images !== undefined ? { images } : {}),
          // ⚠️ L'ORIGINE EST REPRISE TELLE QUELLE : `makeRunItem` construit le
          // run qui alimente le miroir (`startRun` ne pousse de bulle que si
          // l'origine n'est pas synthétique) et la trame `run_started`
          // (`userText` retiré pour une origine synthétique). La perdre ici
          // faisait fabriquer une bulle utilisateur parasite.
          ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
        },
      );
      run.instrumentation.markStage(PHASE.sendReceived);
      // ⚠️ REWIND AVANT toute écriture : si le SDK refuse (flux encore vivant,
      // entrée introuvable), on n'a RIEN modifié — aucun état à réparer.
      const leafAvant = manager.getLeafId();
      try {
        const navigation = await record.session.navigateTree(cible.id);
        if (navigation.cancelled) {
          throw new PiHostError(
            "PI_ABORTED",
            "La relance a été annulée : rien n'a été rejoué.",
            { sessionId, runId: run.runId },
          );
        }
        // ⚠️ NO-OP DU SDK : quand la feuille EST DÉJÀ le message visé (tour
        // rejeté sans la moindre réponse assistant — le cas le plus fréquent),
        // `navigateTree` retourne `{cancelled:false}` SANS RIEN DÉPLACER. On
        // remonte donc d'un cran nous-mêmes, avant de rejouer quoi que ce soit :
        // sans cela, le prompt rejoué devenait un ENFANT du message rejeté et le
        // JSONL gardait DEUX entrées `user` pour un seul message envoyé.
        if (manager.getLeafId() === leafAvant) {
          rewindLeafBeforeEntry(record.session, cible.id, { sessionId });
          logger.debug("pi.retry.navigate.noop", {
            session_id: record.sessionId,
            run_id: run.runId,
            entry_id: cible.id,
          });
        }
      } catch (error) {
        if (error instanceof PiHostError) throw error;
        throw toPiHostError(error, { sessionId, runId: run.runId, logger });
      }
      // Le miroir du transcript suit la branche : le tour raté (message compris)
      // n'existe plus. `startRun` réécrit l'entrée utilisateur juste après, à la
      // MÊME place — donc aucun doublon, ni en direct ni au rechargement.
      dropTrailingUserTurn(record);
      // ⚠️ ASSERTION DE COHÉRENCE JSONL ↔ MIROIR : à cet instant précis (après le
      // retour en arrière, avant le rejeu) le MIROIR et la branche doivent
      // compter le MÊME nombre de messages utilisateur. Une divergence signale un
      // bug de synchronisation : on le DIT (jamais continuer muet), sans refuser
      // la relance — un miroir déjà désaligné pour une autre raison (reprise,
      // compaction) ne doit pas bloquer le bouton « Réessayer ».
      const branchUsers = countBranchUserMessages(manager.getBranch());
      const mirrorUsers = record.transcript.filter(
        (entry) => entry.role === "user",
      ).length;
      if (branchUsers !== mirrorUsers) {
        logger.warn("pi.retry.transcript.desync", {
          session_id: record.sessionId,
          run_id: run.runId,
          branch_users: branchUsers,
          mirror_users: mirrorUsers,
        });
      }
      void startRun(record, run);
      return { runId: run.runId, sessionId: record.sessionId, queued: false };
    },

    /**
     * ⚠️ LOT 26 — publie un message ASSISTANT sans tour de modèle (résultat d'un
     * déclencheur planifié). Persisté dans le JSONL (`appendMessage`), versé au
     * transcript, ANNONCÉ par les trames habituelles : l'interface affiche une
     * réponse normale, et un rechargement la retrouve.
     *
     * ⚠️ DEPUIS LE LOT 27 (2026-11-04), c'est aussi le chemin de `envoyer_message` : le
     * corps est écrit par `publierDansSession` (une seule implémentation, donc un seul
     * ordre de trames et une seule persistance, que l'appelant soit le résultat d'un
     * déclencheur ou un message du modèle).
     */
    async publierMessage(sessionId: string, texte: string): Promise<void> {
      const record = recordFor(sessionId);
      if (!record) {
        throw new PiHostError("PI_SESSION_ERROR", "Session inconnue.", { sessionId });
      }
      const corps = typeof texte === "string" ? texte.trim() : "";
      if (corps === "") {
        throw new PiHostError(
          "PI_SESSION_ERROR",
          "Message vide : rien à publier.",
          { sessionId },
        );
      }
      publierDansSession(record, corps);
    },

    async abort(sessionId: string, runId?: string): Promise<void> {
      const record = recordFor(sessionId);
      if (!record) return;

      // Le Stop vide la file (arrêt net).
      const cleared = record.queue.splice(0);
      for (const queued of cleared) {
        queued.instrumentation.complete("abort");
        emitEvent({
          type: "run_finished",
          sessionId: record.sessionId,
          runId: queued.runId,
          reason: "abort",
        });
        queued.instrumentation.emitSummary();
      }

      const run = record.currentRun;
      if (!run) return; // abort en idle = no-op idempotent
      if (runId && run.runId !== runId) return;

      run.abortRequested = true;
      run.abortController.abort();

      // Sérialisation : on attend que le run soit réellement en vol avant
      // d'appeler l'abort du SDK, sinon l'abort serait perdu (race).
      if (!run.agentStarted) {
        await Promise.race([
          run.startPromise,
          new Promise<void>((resolve) =>
            setTimeout(resolve, ABORT_SERIALIZE_TIMEOUT_MS).unref(),
          ),
        ]);
      }
      try {
        await record.session.abort();
      } catch (error) {
        logger.warn("pi.abort.failed", {
          session_id: record.sessionId,
          run_id: run.runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },

    subscribe(sessionId: string, listener: PiEventListener): () => void {
      const record = sessions.get(sessionId);
      if (!record) return () => undefined;
      record.listeners.add(listener);
      return () => {
        record.listeners.delete(listener);
      };
    },

    subscribeAll(listener: PiEventListener): () => void {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },

    recordRunStage(sessionId: string, runId: string, stage: string): void {
      const record = recordFor(sessionId);
      const run = record?.currentRun;
      if (run && run.runId === runId) {
        run.instrumentation.markStage(stage);
      }
    },

    recordRunTtsMetrics(
      sessionId: string,
      runId: string,
      metrics: RunTtsMetrics,
    ): void {
      const record = recordFor(sessionId);
      const run = record?.currentRun;
      if (run && run.runId === runId) {
        run.instrumentation.recordTtsMetrics(metrics);
      }
    },

    async applyLlmConfig(options: ApplyLlmConfigOptions): Promise<void> {
      if (!modelRuntime) return; // Host non démarré : rien à recharger.
      // 1) Réécrit `models.json` (nouveau FOURNISSEUR `baseUrl`/`api` et/ou
      //    nouveau modèle) puis rafraîchit le runtime PARTAGÉ (léger ET lourd)
      //    EN PLACE. Le worker lourd, qui re-résout sa référence à chaque job,
      //    voit ainsi le nouveau fournisseur/modèle.
      if (options.modelsConfig !== undefined) {
        writeModelsFile(paths, options.modelsConfig, logger);
      }
      await refreshSharedModelRuntime({
        authPath: join(paths.agentDir, "auth.json"),
        modelsPath: paths.modelsPath,
      });
      // 2) Re-résout le modèle de conversation + son thinking.
      const nextModel = resolveSdkModel(modelRuntime, options.conversationModel);
      if (!nextModel) {
        logger.warn("pi.model.reload.unresolved", {
          model: options.conversationModel,
        });
        return;
      }
      resolvedModel = nextModel;
      resolvedThinking =
        options.conversationThinking ??
        resolveSdkThinking(modelRuntime, options.conversationModel) ??
        resolvedThinking;
      logger.info("pi.model.reloaded", {
        model: `${nextModel.provider}/${nextModel.id}`,
        thinking: resolvedThinking ?? null,
      });
      // 3) Applique AUX SESSIONS INACTIVES ; un run EN VOL gardera son modèle
      //    jusqu'à sa fin (la bascule se fait au prochain `startRun`). On ATTEND
      //    l'application pour que `applyLlmConfig` soit terminée à son retour.
      await Promise.all(
        [...sessions.values()]
          .filter((record) => !record.currentRun)
          .map((record) => ensureRecordModel(record)),
      );
    },

    getState(sessionId?: string): SessionState | undefined {
      const record = recordFor(sessionId);
      if (!record) return undefined;
      return buildState(record);
    },

    async listSessions(): Promise<SessionInfo[]> {
      const list = await SessionManager.list(
        paths.cwd,
        paths.sessionsDir,
      ).catch(() => []);
      const mapped: SessionInfo[] = list.map((info) => ({
        sessionId: info.id,
        sessionFile: info.path,
        ...(info.name ? { name: info.name } : {}),
        title: titleFrom(info.name, info.firstMessage),
        cwd: info.cwd,
        createdAt: info.created.toISOString(),
        updatedAt: info.modified.toISOString(),
        messageCount: info.messageCount,
        firstMessage: info.firstMessage,
      }));
      // Fusionne TOUTE session VIVANTE dont le fichier n'est pas encore
      // persisté (un fil neuf ne s'écrit qu'à la première réponse assistant) :
      // sinon « Nouvelle conversation » (et tout fil en cours d'écriture)
      // n'apparaîtrait pas dans la liste. La session FOCALISÉE passe en tête.
      const extra: SessionInfo[] = [];
      for (const record of sessions.values()) {
        if (mapped.some((info) => info.sessionId === record.sessionId)) continue;
        if (record === currentRecord) {
          extra.unshift(currentSessionSummary(record));
        } else {
          extra.push(currentSessionSummary(record));
        }
      }
      mapped.unshift(...extra);
      return mapped.slice(0, MAX_SESSIONS);
    },

    async renameSession(id: string, title: string): Promise<void> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      // Titre normalisé sur UNE ligne : le SDK refuse déjà les sauts de ligne.
      const normalized = title.replace(/\s+/g, " ").trim();
      if (normalized.length > 0) {
        // Doublons REFUSÉS (insensible à la casse/aux espaces) : message honnête.
        const existing = await host.listSessions();
        const needle = normalized.toLowerCase();
        const clash = existing.find(
          (info) =>
            info.sessionId !== id &&
            (info.title ?? "").trim().toLowerCase() === needle,
        );
        if (clash) {
          throw new PiHostError(
            "PI_SESSION_ERROR",
            `Le titre « ${normalized} » est déjà utilisé par une autre conversation.`,
            { sessionId: id },
          );
        }
      }
      // Session courante attachée : renommage NATIF sur le SessionManager vivant
      // (persisté dès que le fil a un premier message assistant).
      const live =
        sessions.get(id) ?? (currentRecord?.sessionId === id ? currentRecord : undefined);
      if (live) {
        live.session.sessionManager.appendSessionInfo(normalized);
        return;
      }
      // Sinon : ouverture du JSONL et ajout d'une entrée `session_info`.
      const file = await host.sessionFileFor(id);
      if (!file || !existsSync(file)) {
        throw new PiHostError("PI_SESSION_ERROR", "Conversation introuvable.", {
          sessionId: id,
        });
      }
      const manager = SessionManager.open(file, paths.sessionsDir, paths.cwd);
      manager.appendSessionInfo(normalized);
    },

    async setAsideSession(id: string): Promise<void> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      const live = sessions.get(id);
      const isCurrent = currentRecord?.sessionId === id;
      const file = await host.sessionFileFor(id);
      if (!live && (!file || !existsSync(file))) {
        throw new PiHostError("PI_SESSION_ERROR", "Conversation introuvable.", {
          sessionId: id,
        });
      }
      // ⚠️ CAPTURE AVANT DÉPLACEMENT : l'archive et la passe de mémoire ont
      // besoin de la conversation ENTIÈRE (messages + titre). Lecture seule et
      // non fatale : un échec de capture n'empêche JAMAIS la mise de côté.
      const captured = captureConversation(id, live, file);
      // ⚠️ ORDRE OBLIGATOIRE quand c'est une session VIVANTE : on la retire du
      // registre et on FERME son runtime AVANT de déplacer son fichier, sinon
      // le prochain `_persist` du SDK recréerait le JSONL au chemin déplacé
      // (fil fantôme). La session OUVERTE bascule alors sur « état vide »
      // (`currentRecord = undefined`), comme avant E0.
      if (live) {
        if (currentRecord === live) currentRecord = undefined;
        await host.abort(id).catch(() => undefined);
        await detachRecord(live);
      }
      // Déplacement horodaté : récupérable à la main, invisible à la liste.
      if (file && existsSync(file)) {
        const asideDir = join(paths.sessionsDir, ASIDE_DIR, timestampSlug());
        try {
          mkdirSync(asideDir, { recursive: true });
          renameSync(file, join(asideDir, basename(file)));
        } catch (error) {
          throw toPiHostError(error, { logger, sessionId: id });
        }
      }
      logger.info("pi.session.set_aside", {
        session_id: id,
        was_current: isCurrent,
        aside_dir: file ? join(paths.sessionsDir, ASIDE_DIR) : null,
      });
      // ⚠️ APRÈS le succès du déplacement, et SANS `await` : la mise de côté est
      // IMMÉDIATE (piège n°1 : « ça mouline 30 s sur téléphone »). Archive +
      // passe de mémoire tournent DERRIÈRE, silencieusement, et un échec ne
      // remonte JAMAIS à l'appelant.
      if (captured) void afterSetAside(captured);
    },

    /**
     * SUPPRESSION DÉFINITIVE (aucune corbeille, aucune annulation).
     *
     * ⚠️ La MÉMOIRE n'est pas concernée : on n'écrit rien, on ne supprime aucun
     * souvenir. Seul le fichier de la conversation est effacé.
     */
    async deleteSession(id: string): Promise<void> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      const live = sessions.get(id) ?? (currentRecord?.sessionId === id ? currentRecord : undefined);
      const file = await host.sessionFileFor(id);
      if (!live && (!file || !existsSync(file))) {
        throw new PiHostError("PI_SESSION_ERROR", "Conversation introuvable.", {
          sessionId: id,
        });
      }
      const isCurrent = currentRecord?.sessionId === id;
      // ⚠️ ORDRE IMPÉRATIF : (1) arrêt du run EN COURS et vidage de la file,
      // (2) fermeture du runtime, (3) EFFACEMENT. Effacer avant de fermer
      // laisserait le prochain `_persist` du SDK recréer le fichier supprimé
      // (fil fantôme) — même piège que la mise de côté.
      if (live) {
        if (currentRecord === live) currentRecord = undefined;
        await host.abort(id).catch((error: unknown) => {
          logger.warn("pi.session.delete.abort.failed", {
            session_id: id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        await detachRecord(live);
      }
      let fileDeleted = false;
      if (file && existsSync(file)) {
        try {
          unlinkSync(file);
          fileDeleted = true;
        } catch (error) {
          throw toPiHostError(error, { logger, sessionId: id });
        }
      }
      logger.info("pi.session.deleted", {
        session_id: id,
        was_current: isCurrent,
        file_deleted: fileDeleted,
      });
    },

    /**
     * COMPACTION FORCÉE : PASSE DE MÉMOIRE **puis** compression du fil.
     *
     * ⚠️ L'ORDRE est la demande explicite de l'utilisateur : la passe de
     * remplissage tourne jusqu'au bout AVANT que la compaction ne rassemble le fil.
     * ⚠️ La compaction est celle du SDK (`AgentSession.compact()`), donc le MÊME
     * mécanisme qu'une compaction naturelle (même découpage, même prompt de
     * résumé, même entrée `CompactionEntry`), pas une imitation.
     */
    async compactSession(id: string, opts: CompactOptions = {}): Promise<CompactOutcome> {
      if (!ready) {
        throw new PiHostError("PI_NOT_READY", "Host Pi non démarré.");
      }
      const file = await host.sessionFileFor(id);
      let record =
        sessions.get(id) ?? (currentRecord?.sessionId === id ? currentRecord : undefined);
      if (!record) {
        // Conversation NON VIVANTE : on l'OUVRE sans changer le focus (aucun run
        // n'est tué, aucun fil n'est volé à l'utilisateur).
        if (!file || !existsSync(file)) {
          throw new PiHostError("PI_SESSION_ERROR", "Conversation introuvable.", {
            sessionId: id,
          });
        }
        let manager: SessionManager;
        try {
          manager = SessionManager.open(file, paths.sessionsDir, paths.cwd);
        } catch (error) {
          throw toPiHostError(error, { logger, sessionId: id });
        }
        record = await openRecord(manager);
      }
      // 1) LECTURE de la conversation ENTIÈRE (LECTURE SEULE, non fatale) : c'est
      // la matière de la passe de mémoire. La compaction n'en dépend pas.
      const captured = captureConversation(id, record, file);
      const messageCount = captured?.messages.length ?? record.transcript.length;
      if (messageCount < COMPACT_MIN_MESSAGES) {
        // Message CLAIR plutôt qu'un succès vide (piège de la demande).
        throw new PiHostError(
          "PI_SESSION_ERROR",
          "Cette conversation est vide ou trop courte : il n'y a rien à compacter.",
          { sessionId: id },
        );
      }
      // 2) PASSE DE MÉMOIRE D'ABORD — attendue, progression annoncée.
      opts.onProgress?.({ phase: "memory" });
      const memory = await runMemoryPassBeforeCompact(
        id,
        captured,
        opts.onProgress
          ? (part, parts) => opts.onProgress?.({ phase: "memory", part, parts })
          : undefined,
      );
      // 3) Le run EN COURS (s'il y en a un) est arrêté PROPREMENT avant la
      // compaction : `compact()` du SDK appelle `abort()`, mais la FILE d'attente
      // du host doit aussi être vidée, sinon un message repartirait après.
      await host.abort(id).catch((error: unknown) => {
        logger.warn("pi.session.compact.abort.failed", {
          session_id: id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      // 4) COMPACTION (même chemin que `/compact` : hook `session_before_compact`
      // inclus, donc la consolidation habituelle de la mémoire s'applique aussi).
      opts.onProgress?.({ phase: "compact" });
      logger.info("pi.session.compact.begin", { session_id: id });
      let result: { tokensBefore: number; estimatedTokensAfter?: number; summary: string };
      try {
        result = await record.session.compact();
      } catch (error) {
        throw compactFailure(error, id);
      }
      logger.info("pi.session.compact", {
        session_id: id,
        tokens_before: result.tokensBefore,
        tokens_after: result.estimatedTokensAfter ?? null,
        summary_chars: result.summary.length,
        memory_ran: memory.ran,
        memory_reason: memory.reason ?? null,
        memory_added: memory.added,
        memory_updated: memory.updated,
        memory_skipped: memory.skipped,
      });
      return {
        memory,
        tokensBefore: result.tokensBefore,
        ...(result.estimatedTokensAfter !== undefined
          ? { tokensAfter: result.estimatedTokensAfter }
          : {}),
      };
    },

    async sessionFileFor(id: string): Promise<string | undefined> {
      // Session VIVANTE (focalisée OU en arrière-plan) : son fichier est connu
      // même s'il n'est pas encore persisté sur disque.
      const live = sessions.get(id);
      if (live) {
        try {
          return live.session.sessionManager.getSessionFile();
        } catch {
          // ignore : repli sur la liste persistée
        }
      }
      const list = await SessionManager.list(
        paths.cwd,
        paths.sessionsDir,
      ).catch(() => []);
      return list.find((info) => info.id === id)?.path;
    },

    async stop(): Promise<void> {
      ready = false;
      unsubscribeExternal?.();
      unsubscribeExternal = undefined;
      globalListeners.clear();
      for (const record of sessions.values()) {
        try {
          record.unsubscribe();
        } catch {
          // ignore
        }
      }
      // ⚠️ E0 : FERMER TOUS les runtimes (un par conversation vivante), pas
      // seulement le dernier — sinon des runtimes orphelins survivraient à
      // l'arrêt de l'hôte.
      const toDispose = [...sessions.values()];
      sessions.clear();
      currentRecord = undefined;
      for (const record of toDispose) {
        try {
          await record.runtime.dispose();
        } catch (error) {
          logger.warn("pi.stop.failed", {
            session_id: record.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      restoreEnv?.();
      restoreEnv = undefined;
      startPromise = undefined;
    },
  };

  return host;
}
