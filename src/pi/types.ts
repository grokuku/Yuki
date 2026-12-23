/**
 * Types PUBLICS de la façade `PiHost`.
 *
 * RÈGLE : aucun type du SDK Pi n'apparaît dans ce fichier. Tout ce qui sort de
 * la façade est du JSON simple, sérialisable, agnostique du SDK et du
 * fournisseur de modèle. La seule exception au principe d'encapsulation est
 * `src/pi/sdk-host.ts`, qui est le seul module autorisé à importer le SDK.
 */

import type { AgentDirectoryPort } from "../agents/directory.js";
import type {
  ExecutionServicePort,
  ScreenshotServicePort,
  SecretRequestToolPort,
} from "../agents/execution.js";
import type { SecretDirectoryPort } from "../secrets/directory.js";
import type { DelegateServicePort } from "../delegation/ports.js";
import type {
  LibrarianArchivePort,
  LibrarianPort,
  LibrarianReadPort,
  LibrarianScreenshotPort,
} from "../librarian/types.js";
import type { LibrarianShotView, LibrarianShotsPort } from "../librarian/shots.js";
import type { HeritagePort } from "../memory/heritage.js";
import type { ConversationArchivePort } from "../memory/conversation-archive.js";
import type { MemoryPort } from "../memory/types.js";
import type { RulesPort } from "../rules/types.js";
import type { PortConsignes } from "../consignes/index.js";
import type { PortOutilsMcp } from "../mcp/decouverte.js";
// ⚠️ TYPE seulement : `src/mcp/agent-dedie.ts` n'importe ni SDK ni typebox.
import type { PortAgentMcp } from "../mcp/agent-dedie.js";
import type { PortPromptDuTour } from "../llm/prompt-du-tour.js";
import type { ReactionsPort } from "../reactions/types.js";
import type {
  ComfyImageFinalPromptView,
  ComfyImageGenerationPort,
  ComfyImageView,
} from "../comfy/index.js";
import type { FilesSendPort } from "../files/types.js";
import type { ScheduledSendPort } from "./sdk/scheduled-send-tool.js";
import type { PlanifierTachePort } from "./sdk/planifier-tache-tool.js";
import type { GeneratedImageFilesPort } from "../files/generated.js";
import type { ModelsConfig } from "../llm/models.js";

/** Niveaux de raisonnement acceptés par le SDK (repris tels quels). */
export type PiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export const PI_THINKING_LEVELS: readonly PiThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Sous-ensemble du logger d'observabilité utilisé par le domaine Pi. */
export interface PiLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Options du rechargement À CHAUD de la configuration des modèles
 * (`PiHost.applyLlmConfig`).
 */
export interface ApplyLlmConfigOptions {
  /**
   * Nouveau contenu GÉNÉRÉ de `models.json` (reconstruit depuis la config
   * effective). Absent ⇒ le fichier n'est pas réécrit (seul le runtime de
   * modèles est rafraîchi).
   */
  modelsConfig?: ModelsConfig;
  /** Référence `provider/modelId` du modèle CONVERSATIONNEL (léger). */
  conversationModel: string;
  /** Niveau de raisonnement du léger (sinon celui déduit de la référence). */
  conversationThinking?: PiThinkingLevel;
}

/** Options de construction du host embarqué. */
export interface PiHostOptions {
  /**
   * Bot PROPRIÉTAIRE de ce host (lot 36, L3-d).
   *
   * ⚠️ Un `PiHost` par bot : chacun a SES sessions (`sessionsDir`), SON prompt
   * système et SES ports. Cet identifiant ne sert qu'à DIRE au journal à quel
   * bot appartient un host (`pi.ready`) — jamais à router un message (c'est L4).
   * Absent ⇒ host nu (tests, doubles) : rien ne prétend appartenir à un bot.
   */
  botId?: string;
  /** Répertoire d'état du SDK (settings.json, auth.json, models.json…). */
  agentDir: string;
  /** Répertoire de travail effectif (nomme le dossier de sessions). */
  cwd: string;
  /** Contenu du prompt système généraliste (remplace celui du SDK). */
  systemPrompt: string;
  /**
   * PROMPT DU TOUR : identité, personnalité, prompt léger/lourd et liste
   * d'outils RELUS À CHAQUE TOUR (`PortPromptDuTour`).
   *
   * ⚠️ Présent ⇒ une extension SDK est enregistrée EN PREMIER dans la chaîne :
   * elle REMPLACE le prompt de base du tour par la composition fraîche. C'est ce
   * qui fait qu'éditer une personnalité, un prompt ou les règles prend effet au
   * MESSAGE SUIVANT, sans redémarrage (bug du 2026-11-14 : le prompt du host
   * était figé, `grolaf` répondait « je suis là — Yuki »).
   *
   * `systemPrompt` reste la valeur de DÉPART et le secours : si la relecture
   * échoue dès le premier tour, c'est elle qui est utilisée.
   *
   * Absent ⇒ comportement d'avant (prompt figé au démarrage ; host nu, tests).
   */
  promptDuTour?: PortPromptDuTour;
  /** Répertoire de stockage des sessions (JSONL). */
  sessionsDir?: string;
  /** Répertoire HOME inscriptible (replis du SDK via `os.homedir()`). */
  home?: string;
  /** Modèle par défaut, au format `provider/modelId` (ex. `llm-light/gemma4:31b`). */
  model?: string;
  /** Niveau de raisonnement initial. */
  thinking?: PiThinkingLevel;
  /** Fichier de réglages à seeder sur le volume au premier démarrage. */
  settingsSeedPath?: string;
  /**
   * Contenu GÉNÉRÉ de `models.json`, écrit sur le volume au démarrage (Lot 11).
   * Absent ⇒ le host n'écrit pas le fichier (tests, host nu).
   */
  modelsConfig?: ModelsConfig;
  /**
   * Allowlist d'outils (builtins + noms d'outils custom) imposée au SDK.
   * Remplace l'ancienne valeur `noTools: "all"` : le léger garde une liste
   * EXPLICITE (lecture seule + délégation), jamais d'écriture/exécution.
   */
  tools?: readonly string[];
  /** Outils custom opaques fournis par le câblage (SDK, hors façade). */
  customTools?: readonly unknown[];
  /**
   * SERVEURS MCP du bot (lot 3) : les outils DÉCOUVERTS au démarrage
   * (`mcp_<serveur>_<outil>`, `src/mcp/decouverte.ts`).
   *
   * Présent ⇒ la façade fabrique UNE définition d'outil par outil découvert
   * (`src/pi/sdk/mcp-tools.ts`) et route chaque appel vers le bon serveur.
   * Absent ⇒ aucun outil MCP (bot sans capacité `mcp`, aucun serveur déclaré,
   * ou découverte en échec : le host démarre quand même).
   *
   * ⚠️ La liste est FIGÉE au démarrage : elle n'est jamais relue pendant un tour.
   */
  outilsMcp?: PortOutilsMcp;
  /**
   * SERVEURS MCP en « AGENT DÉDIÉ » (case `mcp.serveurs[].agentDedie`) : un port
   * par serveur concerné, exposé au bot sous UN SEUL nom (`agent_mcp_<serveur>`).
   *
   * Présent ⇒ la façade fabrique une définition par serveur
   * (`src/pi/sdk/mcp-agent-tools.ts`) dont l'exécution passe par un SOUS-AGENT
   * (worker lourd, `src/pi/sdk/mcp-agent-worker.ts`) qui porte les N outils du
   * serveur dans son propre contexte. Absent ⇒ aucun outil `agent_mcp_*` (et
   * l'allowlist n'en contient aucun : les deux disent la même chose).
   *
   * ⚠️ Les N outils de ces serveurs ne sont PAS dans `outilsMcp` : ils ne sont
   * exposés ni au modèle, ni à l'allowlist du bot.
   */
  agentsMcp?: readonly PortAgentMcp[];
  /** Source d'événements additionnels (délégation) relayée sur le bus. */
  eventSource?: PiEventSource;
  /**
   * Port de délégation. Présent ⇒ la façade construit et expose les outils
   * `delegate`/`job_status`/`cancel_job`. Absent ⇒ aucun outil de délégation.
   */
  delegation?: DelegateServicePort;
  /**
   * Port d'exécution déléguée (Lot 4). Présent ⇒ la façade construit l'outil
   * `run_command` (garde-fou par agent appliqué côté Yuki). ⚠️ INVERSION DES
   * RÔLES : l'outil n'est réellement exposé que si l'allowlist du rôle le
   * contient — c'est le cas du worker LOURD (session éphémère), jamais du léger.
   * La session légère ne reçoit donc plus ce port.
   */
  execution?: ExecutionServicePort;
  /**
   * Port de CAPTURE D'ÉCRAN par l'agent (Lot 4, extension). Présent ⇒ la façade
   * construit l'outil `capturer_ecran` (même garde-fou que `run_command`).
   * ⚠️ INVERSION DES RÔLES : exposé uniquement au worker LOURD (allowlist) ; la
   * session légère ne reçoit plus ce port.
   */
  screenshots?: ScreenshotServicePort;
  /**
   * Port de CONSULTATION des agents appairés (Lot 4, extension). Présent ⇒ la
   * façade expose les outils `lister_agents` et `etat_agent` (LECTURE SEULE).
   * Indépendant de `execution` : consulter n'est pas exécuter.
   */
  directory?: AgentDirectoryPort;
  /**
   * Port de CONSULTATION des secrets du coffre. Présent ⇒ la façade expose
   * l'outil `lister_secrets` (LECTURE SEULE, NOMS seulement — jamais une valeur).
   * Indépendant de l'exécution : savoir quels secrets existent n'est pas agir.
   */
  secrets?: SecretDirectoryPort;
  /**
   * Port de DEMANDE de secret par le modèle (`demander_secret`). Présent ⇒ la
   * façade expose l'outil qui ouvre une fenêtre de saisie DANS la conversation.
   * ⚠️ RÉSERVÉ AU LÉGER (celui qui converse) : le worker lourd n'a pas cet outil.
   */
  secretRequests?: SecretRequestToolPort;
  /**
   * Lot 13 : archive « vie antérieure ». Présent ⇒ la façade expose l'outil de
   * consultation `archive_vie_anterieure` (LECTURE SEULE) et enregistre
   * l'extension qui signale son EXISTENCE (une ligne, jamais son contenu).
   * Absent ⇒ ni outil ni signal (host nu, tests).
   */
  heritage?: HeritagePort;
  /**
   * Archive des conversations MISES DE CÔTÉ (fichiers du volume `state`, index
   * plein texte FTS5). Présente ⇒ (a) la conversation est ARCHIVÉE EN ENTIER à
   * la mise de côté et (b) la façade expose l'outil de recherche
   * `chercher_conversations_archivees` (LECTURE SEULE, sur demande explicite).
   * ⚠️ L'archive n'est JAMAIS injectée dans le prompt : seul l'outil la lit.
   */
  conversationArchive?: ConversationArchivePort;
  /**
   * Libraire de Pi-Web (recherche documentaire + web). Présent ⇒ la façade expose
   * les outils (`recherche_libraire`, `liste_libraire`, `lire_libraire`,
   * `archive_libraire`, et `lire_page_web` si `read` est fourni). `client` sert la
   * lecture, `archive` la soumission en tâche de fond. Absent ⇒ aucun outil (URL
   * de base non renseignée, tests).
   * ⚠️ `read` (LECTURE du TEXTE d'une page) et `screenshot` + `shots` (CAPTURE,
   * pour vérifier un RENDU) sont optionnels et indépendants.
   */
  librarian?: {
    client: LibrarianPort;
    archive: LibrarianArchivePort;
    /** Port de LECTURE du TEXTE d'une page web (`POST /read`) ⇒ `lire_page_web`. */
    read?: LibrarianReadPort;
    screenshot?: LibrarianScreenshotPort;
    shots?: LibrarianShotsPort;
    /**
     * COPIE de la capture dans le store des FICHIERS (comme une image générée,
     * `src/files/generated.ts`) : sans elle, une capture n'a aucun identifiant du
     * store des fichiers, donc rien à publier dans un canal.
     */
    files?: GeneratedImageFilesPort;
    onShot?: (view: LibrarianShotView) => void;
    captureEnabled?: () => boolean;
  };
  /**
   * FICHIERS échangés avec l'utilisateur. Présent ⇒ la façade expose l'outil
   * `envoyer_fichier` (Yuki renvoie un fichier DÉJÀ présent dans la
   * conversation : fichier reçu, ou fichier déposé pour l'utilisateur).
   * Absent ⇒ aucun outil (tests, host nu).
   */
  files?: FilesSendPort;
  /**
   * ENVOI PROGRAMMÉ (`programmer_envoi`, lot 28) : Yuki publie un message PLUS TARD,
   * texte FIGÉ, dans cette conversation ou dans un canal suivi.
   *
   * ⚠️ Aucun modèle n'est appelé à l'heure dite et aucune machine n'est touchée : c'est
   * un message, pas une action. Le port porte les BORNES (délai minimal 30 s, 20 envois
   * en attente) et la persistance — l'outil ne décide de rien. ⚠️ AUCUN horizon de date
   * (2026-11-22) : une échéance lointaine est acceptée.
   * Absent ⇒ aucun outil (host nu, tests).
   */
  envoisProgrammes?: ScheduledSendPort;
  /**
   * TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : Yuki fait AGIR un LLM à une heure dite
   * (l'instruction est une DEMANDE exécutée par le worker lourd, dont le RÉSULTAT est
   * publié dans la conversation demandeuse).
   *
   * ⚠️ À ne pas confondre avec `envoisProgrammes` : là-bas le texte est FIGÉ et aucun
   * modèle n'est appelé ; ici la tâche est EXÉCUTÉE. Le port porte les bornes (30 s,
   * quotas, fin de récurrence), le nom slugifié, la cible ET le périmètre (les tâches de
   * CE bot, créées par le modèle) — l'outil ne décide de rien. ⚠️ AUCUN horizon de date
   * (2026-11-22) : une échéance lointaine est acceptée.
   * Absent ⇒ aucun outil (host nu, tests, runs de canal).
   */
  planifierTache?: PlanifierTachePort;
  /**
   * IMAGES GÉNÉRÉES (serveur ComfyUI). Présent ⇒ la façade expose l'outil
   * `generer_image` (Yuki génère une image, la VOIT et peut régénérer) et
   * l'extension qui rappelle la liste des styles disponibles à chaque tour.
   * Absent ⇒ aucun outil, aucune injection (host nu, tests).
   *
   * ⚠️ `styles.enabled()` est relu à chaque tour et `generator` à chaque appel :
   * importer un workflow ou changer l'URL du serveur ne demande aucun redémarrage.
   * `onImage` émet la vue vers l'interface (trame de contrôle `image`) ; sans lui,
   * l'image est quand même transmise au modèle mais rien n'est affiché dans le fil.
   */
  images?: {
    generator: ComfyImageGenerationPort;
    onImage?: (view: ComfyImageView) => void;
    /**
     * COPIE de l'image générée dans le store des FICHIERS de la conversation
     * (`src/files/generated.ts`).
     *
     * ⚠️ Sans elle, une image générée n'est ni listable (`lister_fichiers`), ni
     * lisible (`lire_fichier`), ni transférable (`deposer_fichier`) : elle ne vit
     * que dans le store des images générées. Un ÉCHEC de copie n'échoue jamais la
     * génération — il devient un avertissement dans le résultat de l'outil.
     */
    archive?: GeneratedImageFilesPort;
    /**
     * Émet la FICHE de l'image (prompt final) APRÈS la vue de l'image : elle est
     * affichée SOUS l'image, sans jamais la déplacer. Sans lui, la fiche n'est
     * pas affichée (comportement inchangé).
     */
    onImageFinalPrompt?: (view: ComfyImageFinalPromptView) => void;
    styles: {
      candidates(): Array<{ name: string; description: string; isDefault: boolean }>;
      enabled(): boolean;
    };
    /**
     * CONSIGNES D'ÉCRITURE par workflow (outil `consulter_workflow`).
     *
     * ⚠️ Elles ne DOIVENT jamais être injectées dans le prompt système (elles
     * pèsent à chaque tour) : `candidates()` ne les porte pas, et elles
     * n'arrivent au modèle que par l'outil, à la demande. Elles ne partent
     * jamais non plus dans la scène ni dans le graphe ComfyUI : c'est une
     * consigne POUR Yuki, pas pour le workflow.
     */
    workflows: {
      candidates(): Array<{ name: string; description: string; isDefault: boolean }>;
      /** Consignes d'écriture du workflow nommé (`""` s'il n'en a pas). */
      documentationOf(name: string): string;
    };
  };
  /**
   * BORNE des images transmises à CHAQUE appel modèle (réglage
   * `files.imageRequestBudgetBytes`).
   *
   * ⚠️ Le SDK renvoie à chaque tour TOUT l'historique : une image rendue par
   * `lire_fichier` repartait dans chaque requête suivante, jusqu'au
   * `500 « request entity too large »` du fournisseur — alors que le contexte
   * TEXTE, lui, était petit (et que la compaction ne compte une image que pour
   * ~1 200 jetons). Avec cette borne, l'image est vue UNE fois (le tour qui la
   * produit) puis remplacée par un texte explicite dans les tours suivants.
   *
   * Une FONCTION est relue à CHAQUE appel (`apply: hot`). Absente ⇒ pas de
   * borne (host nu, tests) ; `<= 0` ⇒ pas de borne non plus.
   */
  imageRequestBudgetBytes?: () => number;
  /**
   * Faux ⇒ `send` échoue explicitement en `LLM_UNAVAILABLE` (clé légère
   * manquante). Une FONCTION est lue en direct (bascule à chaud des clés).
   */
  llmAvailable?: boolean | (() => boolean);
  /**
   * RÈGLES STRICTES de Yuki (consignes de l'utilisateur). Présent ⇒ une
   * extension SDK est enregistrée : le bloc `<regles>` est concaténé au prompt
   * système du tour, et son en-tête déclare qu'il PRIME sur la personnalité, la
   * mémoire, l'annuaire et l'archive. Absent ⇒ aucune règle (host nu, tests).
   *
   * ⚠️ Il n'y a PAS d'option `personality` : la personnalité a une seule source,
   * `prompts.personnalite`, composée une fois par `composerPromptSysteme`
   * (`src/llm/prompt-systeme.ts`). Le fichier `personality.md` n'est plus injecté
   * (défaut d'amorçage seulement, voir `src/bots/personnalite-bot.ts`).
   */
  rules?: RulesPort;
  /**
   * CONSIGNES DURABLES du bot (fichier `consignes.md` : deux listes, consignes
   * impératives et faits déclaratifs). Présent ⇒ (a) une extension SDK est
   * enregistrée : les blocs `<consignes>` et `<faits>` sont INSÉRÉS à chaque
   * tour APRÈS la personnalité et AVANT le prompt système (`<regles>` reste en
   * dernier), relus à chaud ; et (b) les quatre outils (`memoriser_consigne`,
   * `ajouter_fait`, `lister_consignes`, `oublier_consigne`) sont exposés.
   * Absent ⇒ ni blocs ni outils (host nu, tests).
   *
   * ⚠️ Ce n'est PAS `memory` : la mémoire est RECHERCHÉE (rappel pertinent), les
   * consignes et les faits sont TOUJOURS injectés.
   */
  consignes?: PortConsignes;
  /**
   * Lot 12 : mémoire durable. Présent ⇒ une extension SDK est enregistrée sur la
   * session légère (rappel borné avant tour, écriture automatique en fin de tour
   * et à la compaction). Absent ⇒ aucune mémoire (host nu, tests).
   */
  memory?: MemoryPort;
  /**
   * RÉACTIONS de l'utilisateur aux messages de Yuki. Présent ⇒ une extension SDK
   * est enregistrée sur la session légère : les N dernières réactions sont
   * injectées dans le PROMPT SYSTÈME du tour suivant (donnée encadrée). Absent ⇒
   * aucune injection (host nu, tests).
   *
   * ⚠️ Une réaction ne déclenche JAMAIS de tour : l'extension ne fait que lire.
   */
  reactions?: ReactionsPort;
  /**
   * SOURCES : programmes extérieurs qui poussent des messages à Yuki.
   *
   * Présent ⇒ AU DÉBUT DE CHAQUE TOUR, le host demande `takePending(runId)` : le
   * service renvoie UN SEUL bloc `<sources>` contenant TOUTES les notifications
   * EN ATTENTE, qui est préfixé au prompt de ce tour (drain GROUPÉ, un seul
   * envoi ⇒ protection du TTFT). Absent ⇒ aucun drain (host nu, tests).
   */
  sources?: SourcesDrainPort;
  logger: PiLogger;
}

/**
 * Port étroit du DRAIN des notifications de sources (`src/sources/**`).
 *
 * ⚠️ Appelé UNIQUEMENT au démarrage d'un run, jamais pendant : c'est ce qui
 * garantit qu'un message de source n'interrompt pas un tour en cours.
 */
export interface SourcesDrainPort {
  /**
   * Bloc `<sources>` des entrées en attente pour CE run, ou `undefined` s'il n'y
   * en a aucune. `runId` permet au service de créditer les entrées de la réponse.
   */
  takePending(runId: string): string | undefined;
}

/** Cible d'ouverture/remplacement de session. */
export interface EnsureSessionOptions {
  /** Reprend un fichier de session précis. */
  sessionFile?: string;
  /** Force la création d'une nouvelle session. */
  new?: boolean;
}

/** Options d'envoi d'un message (extensible — Lot 2 : origine et corrélation de job). */
export interface SendOptions {
  /** Modèle à utiliser pour ce tour (`provider/modelId`). Réservé. */
  model?: string;
  /** Niveau de raisonnement pour ce tour. Réservé. */
  thinking?: PiThinkingLevel;
  /**
   * Origine du message. `job_report` marque un prompt SYNTHÉTIQUE (report d'un
   * job d'arrière-plan) : l'UI ne doit pas afficher de bulle utilisateur.
   */
  origin?: string;
  /** Job d'arrière-plan à l'origine du message (corrélation). */
  jobId?: string;
  /**
   * Fuseau IANA du RÉGLAGE `/config` `ui.timeZone` (défaut `UTC`), transmis par
   * le gateway : il date le préfixe `[horodatage]` du message STOCKÉ.
   *
   * ⚠️ Ce n'est PAS le fuseau du navigateur (comportement d'avant le
   * 2026-11-04) : un même message doit afficher la même heure que Mattermost, qui
   * est en UTC. Absent/invalide ⇒ `UTC` (jamais le fuseau du process).
   */
  timezone?: string;
  /**
   * IMAGES jointes à CE message : une image envoyée par l'utilisateur est VUE
   * par le modèle, pas seulement affichée. Forme LOCALE (base64 + type MIME),
   * volontairement SANS import du SDK : c'est `sdk-host.ts` qui la projette sur
   * `ImageContent`.
   *
   * ⚠️ Un message SYNTHÉTIQUE (report de job, résultat d'exécution) n'en porte
   * JAMAIS : ce n'est pas un tour de l'utilisateur.
   */
  images?: readonly { data: string; mimeType: string }[];
}

/** Poignée renvoyée immédiatement par `send`. */
export interface RunHandle {
  runId: string;
  sessionId: string;
  /** `true` si le message a été mis en file derrière un run en vol. */
  queued: boolean;
}

/** États observables d'une session. */
export type PiSessionStateName = "idle" | "streaming" | "waiting" | "error";

/**
 * Statistiques d'exécution d'un message assistant, PERSISTÉES dans la session.
 * Nombres UNIQUEMENT (jamais de texte : le prompt est éphémère et ne doit pas
 * entrer dans l'historique). Absentes d'un ancien message : l'UI n'affiche
 * alors AUCUN pied (pas de ligne vide fantôme).
 */
export interface RunMetrics {
  /** TTFT en ms (t0 → premier token). Absent si aucun token n'a été streamé. */
  ttftMs?: number;
  /** Durée totale du run en ms. */
  totalMs: number;
  /** Tokens de sortie consommés par le run. Absent si inconnu. */
  tokensOut?: number;
}

/**
 * APPEL D'OUTIL d'un tour, tel que le fil le montre (pastille « ⚡ outil »).
 *
 * ⚠️ C'est une DONNÉE DE SESSION, pas un événement : elle est relue dans les
 * messages que le SDK persiste (`toolCall` de l'assistant, résultat dans le
 * message `toolResult` de même `toolCallId`). Un rechargement la retrouve donc
 * sans dépendre d'un rejeu de trames.
 *
 * ⚠️ Les textes sont DÉJÀ BORNÉS côté serveur (`TOOL_TEXT_MAX_CHARS`) : un
 * argument volumineux (prompt de délégation, contenu de fichier) ne doit ni
 * gonfler le JSONL de session ni la trame envoyée à l'interface.
 */
export interface ToolCallView {
  /** Identifiant SDK de l'appel (corrélation appel → résultat). */
  id: string;
  /** Nom TECHNIQUE de l'outil (`lire_fichier`, `delegate`, `generer_image`…). */
  name: string;
  /** Arguments en texte JSON borné. Absent quand l'appel n'en porte pas. */
  args?: string;
  /** Résultat en texte borné. Absent tant que l'outil n'a pas rendu la main. */
  result?: string;
  /** L'outil a ÉCHOUÉ (le détail l'annonce, la pastille reste neutre). */
  isError?: boolean;
}

/**
 * Entrée de transcript : CONTENU SEUL (jamais de réflexion).
 * `timestamp` = instant du message en ms Unix, quand il est connu (message
 * restauré depuis une session, ou message live). Absent pour un ancien message
 * SANS horodatage : l'UI n'affiche alors AUCUNE heure (jamais d'erreur).
 * `metrics` = statistiques d'exécution restaurées depuis la session (TTFT,
 * total, tokens), ou posées en direct. Absent pour un message SANS statistiques
 * ⇒ l'UI n'affiche alors AUCUN pied.
 *
 * ⚠️ `role: "recap"` = bloc de RÉCAPITULATIF GÉNÉRÉ (jamais une parole de
 * l'utilisateur ni de l'assistant). `origin` porte le titre de la conversation
 * d'origine et `subject` le sujet visé : l'UI les affiche en en-tête du bloc.
 */
export interface TranscriptEntry {
  role: "user" | "assistant" | "recap";
  text: string;
  timestamp?: number;
  metrics?: RunMetrics;
  /**
   * IDENTIFIANT STABLE de l'entrée de session qui porte ce message (le même que
   * celui dont les statistiques sont l'enfant via `parentId`).
   *
   * ⚠️ C'est l'unique corrélation admise pour rattacher une RÉACTION à un
   * message : aucun second identifiant n'est inventé (une réaction attachée au
   * mauvais message ferait apprendre au modèle le contraire). Absent pour une
   * entrée qui n'a pas encore été persistée par le SDK (message en cours de
   * flux) : l'interface n'affiche alors aucune action de réaction.
   */
  id?: string;
  /**
   * Réaction que l'utilisateur a posée sur CE message (identifiant de réaction),
   * telle que le transport l'ajoute depuis le store des réactions. DONNÉE
   * d'affichage : jamais dans le JSONL de session, jamais un message.
   */
  reaction?: string;
  /** Titre de la conversation d'origine (entrée `recap` uniquement). */
  origin?: string;
  /** Sujet visé par le récapitulatif (entrée `recap` uniquement). */
  subject?: string;
  /**
   * ACCUSÉ DE RÉCEPTION de ce message assistant (« C'est parti. », « Deux
   * secondes, je m'en occupe. »).
   *
   * ⚠️ C'EST UN MESSAGE À PART ENTIÈRE : une entrée de transcript qui ne porte
   * QUE lui (`text` vide) et occupe donc SA PROPRE bulle, AVANT la réponse —
   * l'ordre du fil est ACCUSÉ → (image produite par l'action) → RÉPONSE, en
   * direct comme après un rechargement.
   *
   * ⚠️ Le TEXTE est écrit par le MODÈLE (c'est le premier texte de son tour),
   * puis RECONNU par l'hôte quand un outil d'action longue démarre dans le même
   * message. Le repli en dur ne parle que s'il n'a rien écrit. C'est une ligne de
   * STATUT, traitée séparément du contenu à dessein :
   *  - elle est RETENUE pendant le flux et n'est JAMAIS émise comme `delta` de
   *    contenu (donc jamais prononcée par la synthèse vocale, jamais dans le
   *    corps affiché) ;
   *  - elle est PERSISTÉE à part (`yuki.run_ack`, données `{tool, text}`) : elle
   *    revient donc à l'identique après un rechargement, y compris après un
   *    redémarrage du gateway, et le message qui ne portait QU'elle n'ouvre pas
   *    de bulle de corps (aucun doublon) ;
   *  - elle peut exister SANS contenu (run qui s'achève sur une action, sans
   *    texte) : la bulle montre alors l'accusé seul — jamais une bulle vide.
   */
  ack?: string;
  /**
   * APPELS D'OUTILS qui PRÉCÈDENT ce message dans le fil (pastilles ⚡).
   *
   * ⚠️ Rattachement CHRONOLOGIQUE : les appels d'un tour sont posés sur la
   * PREMIÈRE entrée qui suit leur exécution (la réponse du tour), donc
   * l'interface les dessine juste AVANT sa bulle — exactement là où le direct
   * les a posés. Absent quand le tour n'appelle aucun outil (cas courant).
   */
  tools?: ToolCallView[];
  /**
   * AUTEUR réel du message, pour une conversation MIROIR (canal distant).
   *
   * ⚠️ Absent pour les conversations de Yuki : l'interface applique alors le
   * rendu historique (utilisateur / Yuki). Présent, il nomme l'humain (ou le
   * robot) qui a écrit dans le canal — sans lui, tous les participants d'un
   * canal seraient indiscernables.
   */
  author?: { id: string; nom: string; estBot: boolean };
  /**
   * MESSAGE PARENT quand cette entrée est une réponse de FIL (conversation
   * miroir uniquement). Absent pour un message racine et pour toute
   * conversation locale : l'interface n'affiche alors aucun fil.
   */
  threadRootId?: string;
}

/**
 * Job d'arrière-plan NON terminal d'une conversation, tel que le `JobStore` le
 * connaît (`queued` : en file d'admission, `running` : sous-agent en cours).
 *
 * ⚠️ DONNÉE D'ÉTAT : elle ne vient jamais d'un texte du modèle, elle est lue
 * dans le registre des jobs (source de vérité). Elle permet à l'interface de
 * RÉAFFICHER l'activité d'une conversation que l'on vient de rouvrir.
 */
export interface SessionJobInfo {
  jobId: string;
  task: string;
  status: "queued" | "running";
  /** Instant de démarrage réel (ISO) — pour un compteur de durée honnête. */
  startedAt?: string;
}

/** État d'une session, sérialisable tel quel. */
export interface SessionState {
  sessionId: string;
  state: PiSessionStateName;
  activeRunId?: string;
  transcript: TranscriptEntry[];
  /**
   * `true` UNIQUEMENT quand un run est en cours et n'a pas encore produit de
   * contenu (`state === "streaming"` sans texte partiel). L'interface s'en sert
   * pour décider si l'indicateur d'attente doit être affiché — y compris quand
   * elle ROUVRE une conversation qui tournait en arrière-plan (le transcript,
   * lui, ne porte aucune trace de cet état).
   */
  awaitingFirstToken?: boolean;
  /**
   * Jobs d'arrière-plan NON TERMINAUX de cette conversation (lus dans le
   * `JobStore`). Absent quand il n'y en a aucun. Permet de restaurer le bloc
   * d'activité du sous-agent au retour sur un fil, sans jamais ressusciter un
   * job déjà terminé.
   */
  jobs?: SessionJobInfo[];
}

/** Informations sur une session persistée. */
export interface SessionInfo {
  sessionId: string;
  sessionFile?: string;
  name?: string;
  /** Titre d'affichage PRÊT À L'EMPLOI : nom natif, sinon les premiers mots du
   * premier message, sinon un repli honnête (« Conversation sans titre »).
   * Jamais vide, jamais « (no messages) ». */
  title?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  messageCount?: number;
  firstMessage?: string;
}

/**
 * Étape annoncée pendant une COMPACTION FORCÉE (pour une attente VISIBLE : la
 * passe de mémoire puis la compaction peuvent prendre plusieurs minutes).
 */
export interface CompactProgress {
  /** `memory` = passe de remplissage ; `compact` = summarisation du fil. */
  phase: "memory" | "compact";
  /** Morceau en cours (1-based) de la passe de mémoire. */
  part?: number;
  /** Nombre total de morceaux de la passe de mémoire. */
  parts?: number;
}

/** Options d'une compaction forcée. */
export interface CompactOptions {
  /** Progression observée (trame de contrôle côté transport, jamais persistée). */
  onProgress?: (progress: CompactProgress) => void;
}

/**
 * Résultat RÉEL d'une compaction forcée — ce que l'interface peut affirmer sans
 * mentir : ce qui s'est passé pour la mémoire ET pour le fil.
 */
export interface CompactOutcome {
  /** Résultat de la PASSE DE MÉMOIRE qui a précédé la compaction. */
  memory: {
    /** `true` si la passe a réellement tourné. */
    ran: boolean;
    /** Raison de l'absence de passe (`disabled`, `no_extractor`, `empty`, `failed`). */
    reason?: string;
    /** Détail d'un échec, si `reason === "failed"`. */
    error?: string;
    added: number;
    updated: number;
    removed: number;
    skipped: number;
    /** Nombre d'appels modèle réellement effectués par la passe. */
    chunks: number;
  };
  /** Contexte AVANT compaction, en tokens (mesuré par le SDK). */
  tokensBefore: number;
  /** Estimation du contexte APRÈS compaction (heuristique du SDK). */
  tokensAfter?: number;
}

/** Consommation de tokens d'un tour (agnostique du fournisseur). */
export interface PiUsage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
}

/** Raison de fin de run. */
export type RunFinishReason = "done" | "abort" | "error";

/** Canal d'un delta : `thinking` transite mais n'est jamais une réponse. */
export type DeltaChannel = "content" | "thinking";

/** Statut terminal d'un job (sous-ensemble de `JobStatus`). */
export type PiJobTerminalStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/**
 * Événements de vie d'un job relayés sur le bus de la façade. Ils sont produits
 * par la couche délégation et rattachés à la session LÉGÈRE propriétaire.
 *
 * ⚠️ LOT 36 (L11) — CHAQUE ÉVÉNEMENT PORTE SON `botId` : c'est ce qui permet au
 * host d'un bot de ne relayer QUE les jobs de CE bot (`evenementsDuBot`,
 * `src/delegation/par-bot.ts`). Absent ⇒ événement historique (mono-bot).
 */
export type PiJobEvent =
  | {
      type: "job_started";
      sessionId: string;
      jobId: string;
      task?: string;
      botId?: string;
    }
  | {
      type: "job_finished";
      sessionId: string;
      jobId: string;
      status: PiJobTerminalStatus;
      botId?: string;
    }
  | {
      type: "job_report";
      sessionId: string;
      jobId: string;
      runId?: string;
      botId?: string;
    }
  /**
   * E3 — ACTIVITÉ d'un sous-agent (job d'arrière-plan) : progression et étapes,
   * pour le bloc REPLIÉ affiché DANS le fil de la conversation qui l'a lancé.
   *
   * ⚠️ ÉPHÉMÈRE : ce n'est NI un message, NI une entrée d'historique ⇒ jamais
   * dans le transcript, le snapshot, le rejeu ni la mémoire. Le transport le
   * route en trame de CONTRÔLE (jamais bufferisée) et ne l'achemine JAMAIS vers
   * `routeTtsEvent` ⇒ MUET par construction.
   */
  | {
      type: "job_activity";
      sessionId: string;
      jobId: string;
      /** Étape normalisée (chaîne ouverte, voir `PHASE`). */
      stage: string;
      /** Intitulé de la tâche (renseigné à l'étape `job_started`). */
      task?: string;
      /** Extrait de progression du sous-agent (DONNÉE d'affichage, jamais TTS). */
      detail?: string;
      /** Statut terminal (renseigné à l'étape `job_finished`). */
      status?: PiJobTerminalStatus;
      /** Instant ISO de l'étape. */
      at: string;
      /** ⚠️ LOT 36 (L11) : bot qui a délégué le job (voir `PiJobEvent`). */
      botId?: string;
    };

/** Événements normalisés émis par la façade. */
export type PiEvent =
  | {
      type: "run_started";
      sessionId: string;
      runId: string;
      userText?: string;
      /** Origine du run (`job_report` = prompt synthétique). */
      origin?: string;
      /** Job d'arrière-plan corrélé. */
      jobId?: string;
    }
  | {
      type: "delta";
      sessionId: string;
      runId: string;
      channel: DeltaChannel;
      text: string;
    }
  | {
      /**
       * ACCUSÉ DE RÉCEPTION : une ACTION vient de démarrer (délégation, génération
       * d'image, commande envoyée à un agent) et RIEN n'a encore été dit dans ce
       * run. C'est une ligne de STATUT courte, pas une réponse : le fond arrive
       * ensuite. Il ne promet aucun résultat (le ticket de délégation et le badge
       * anti-mensonge portent le vrai état).
       *
       * ⚠️ ÉPHÉMÈRE et MUET : le transport le route en trame de CONTRÔLE (jamais
       * bufferisée, hors transcript/snapshot/rejeu/mémoire) et ne l'envoie JAMAIS à
       * `routeTtsEvent` — il n'est donc pas prononcé par la synthèse vocale.
       */
      type: "ack";
      sessionId: string;
      runId: string;
      /** Outil dont l'action démarre (`delegate`, `generer_image`, `run_command`). */
      tool: string;
      /** Texte COURT et HUMAIN, écrit par le MODÈLE (sinon par le repli). */
      text: string;
      /**
       * ORIGINE de la phrase : `model` (le premier texte du tour) ou `fallback`
       * (le modèle est allé droit à l'outil, le repli en dur a parlé).
       * Sert à MESURER le taux de repli : s'il est élevé, c'est la consigne du
       * prompt qu'il faut renforcer, pas le repli qu'il faut multiplier.
       */
      source: "model" | "fallback";
    }
  | {
      /**
       * Un OUTIL vient de DEMARRER (le modèle a demandé une action et le SDK
       * l'exécute). ÉPHÉMÈRE et MUET : le transport la route en trame de
       * CONTRÔLE (jamais bufferisée, hors TTS) — la pastille n'est pas une
       * parole de Yuki. La trace DURABLE d'un appel vient du transcript relu
       * dans la session (`TranscriptEntry.tools`).
       */
      type: "tool_call";
      sessionId: string;
      runId: string;
      /** Identifiant SDK de l'appel (le résultat le reprend). */
      callId: string;
      /** Nom TECHNIQUE de l'outil. */
      tool: string;
      /** Arguments en texte JSON borné (absent si l'appel n'en porte pas). */
      args?: string;
    }
  | {
      /**
       * Un OUTIL a RENDU LA MAIN (résultat ou échec). Même régime : trame de
       * CONTRÔLE éphémère, jamais prononcée, jamais une trame de contenu.
       */
      type: "tool_result";
      sessionId: string;
      runId: string;
      callId: string;
      tool: string;
      /** Résultat en texte borné. Absent quand l'outil n'a rien rendu. */
      result?: string;
      /** L'outil a ÉCHOUÉ. */
      isError?: boolean;
    }
  | {
      type: "run_finished";
      sessionId: string;
      runId: string;
      reason: RunFinishReason;
      usage?: PiUsage;
      errorMessage?: string;
      /**
       * Identifiant d'entrée de session du message assistant PERSISTÉ par ce run
       * (celui que `run_finished` vient de clore). C'est l'identifiant de
       * corrélation des réactions : l'interface l'attache à la bulle qu'elle
       * vient d'afficher, et s'en sert pour poser une réaction sur CE message.
       * Absent si le SDK n'a persisté aucun message correspondant (réponse vide,
       * échec) : aucune action de réaction n'est alors proposée.
       */
      entryId?: string;
    }
  | {
      type: "phase";
      sessionId: string;
      runId: string;
      stage: string;
      at: string;
      sinceT0Ms: number;
      /** Job corrélé à cet étage (instrumentation de la délégation). */
      jobId?: string;
    }
  | {
      type: "run_summary";
      sessionId: string;
      runId: string;
      ttftMs?: number;
      totalMs: number;
      tokensIn?: number;
      tokensOut?: number;
      /** Lot 7 (optionnel) : t0 → premier octet PCM du 1er segment. */
      ttfaMs?: number;
      /** Lot 7 (optionnel) : cumul synthèse TTS du run. */
      ttsSynthMs?: number;
      /** Lot 7 (optionnel) : nombre de segments TTS synthétisés. */
      ttsSegments?: number;
    }
  | {
      type: "state";
      sessionId: string;
      state: PiSessionStateName;
      activeRunId?: string;
    }
  | PiJobEvent;

/** Source d'événements additionnels relayés sur le bus (couche délégation). */
export interface PiEventSource {
  subscribe(listener: (event: PiEvent) => void): () => void;
}

export type PiEventListener = (event: PiEvent) => void;
