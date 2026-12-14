/**
 * Façade `PiHost` : contrat public du domaine Pi embarqué.
 *
 * L'interface est volontairement agnostique du SDK : types JSON, méthodes
 * asynchrones, événements sérialisables. Elle reste compatible avec une
 * bascule ultérieure vers `pi --mode rpc` sans toucher au reste du projet.
 *
 * L'implémentation v1 in-process vit dans `./sdk-host.ts`, seul module autorisé
 * à importer le SDK. `createPiHost` s'y délègue.
 */

import { createSdkPiHost } from "./sdk-host.js";
import type { RunTtsMetrics } from "./instrumentation.js";
import type {
  ApplyLlmConfigOptions,
  CompactOptions,
  CompactOutcome,
  EnsureSessionOptions,
  PiEventListener,
  PiHostOptions,
  RunHandle,
  SendOptions,
  SessionInfo,
  SessionState,
} from "./types.js";

export interface PiHost {
  /** Construit le loader/runtime, ouvre la session initiale et pose l'abonnement. */
  start(): Promise<void>;
  /** `true` une fois l'abonnement posé (autorise `send`). */
  isReady(): boolean;
  /** Identifiant de la session courante (celle du client). */
  currentSessionId(): string | undefined;

  /** Ouvre ou crée une session (reprend la plus récente par défaut). */
  ensureSession(target?: EnsureSessionOptions): Promise<SessionState>;
  /** Remplace la session courante par une nouvelle session. */
  newSession(): Promise<SessionState>;
  /** Reprend la session la plus récente (ou en crée une si aucune). */
  continueRecent(): Promise<SessionState>;
  /** Reprend un fichier de session précis. */
  resume(sessionFile: string): Promise<SessionState>;

  /** Accepte un message et renvoie une poignée immédiate. */
  send(sessionId: string, text: string, opts?: SendOptions): RunHandle;
  /**
   * RELANCE le dernier message UTILISATEUR d'une conversation (bouton
   * « Réessayer »).
   *
   * ⚠️ CE N'EST PAS `send` AVEC LE MÊME TEXTE : la session est d'abord remise
   * AVANT ce message (le tour raté disparaît de l'historique persisté), puis il
   * est rejoué — sans quoi le message apparaîtrait DEUX fois après reconnexion.
   * Refuse (`PiHostError`) si un tour est en cours ou si aucun message
   * utilisateur n'est retrouvable. Optionnel pour rester rétro-compatible avec
   * les doubles de test : sans lui, la relance est refusée explicitement.
   */
  retryLastTurn?(sessionId: string, opts?: SendOptions): Promise<RunHandle>;
  /** Interrompt le run en vol (ou un run précis) et vide la file. Idempotent. */
  abort(sessionId: string, runId?: string): Promise<void>;

  /**
   * ⚠️ LOT 26 — PUBLIE un message ASSISTANT dans une conversation LOCALE **sans
   * tour de modèle** (aucune génération, aucun prompt).
   *
   * Usage : le résultat d'une tâche de fond née d'un DÉCLENCHEUR PLANIFIÉ. Le
   * worker lourd a déjà produit le texte ; le faire passer par un tour du léger
   * serait un détour (et un second rédacteur inutile).
   *
   * Ce que fait la méthode : le message est PERSISTÉ dans le JSONL de la session
   * (`appendMessage`), versé au transcript et ANNONCÉ par les trames habituelles
   * (`run_started` → `delta` → `run_finished`), donc affiché comme une réponse
   * normale — rechargement compris. Le texte est publié TEL QUEL (déjà filtré par
   * l'appelant : marqueur `DÉSACTIVER` retiré).
   *
   * ⚠️ Optionnel pour rester rétro-compatible avec les doubles de test : sans
   * lui, un résultat de déclencheur ne peut pas être publié (l'appelant le DIT).
   */
  publierMessage?(sessionId: string, texte: string): Promise<void>;

  /** S'abonne aux événements d'une session. Renvoie la fonction de désabonnement. */
  subscribe(sessionId: string, listener: PiEventListener): () => void;
  /** S'abonne à tous les événements, toutes sessions confondues (transport). */
  subscribeAll(listener: PiEventListener): () => void;

  /**
   * Lot 7 : marque un étage d'instrumentation TTS sur un run en vol. Émet un
   * `phase` corrélé (mêmes logging/corrélation que les étages texte). Optionnel
   * pour rester rétro-compatible avec les doubles de test.
   */
  recordRunStage?(sessionId: string, runId: string, stage: string): void;

  /**
   * Lot 7 : enregistre les métriques TTS cumulées d'un run — alimente les
   * champs `ttfaMs`/`ttsSynthMs`/`ttsSegments` de `run_summary`.
   */
  recordRunTtsMetrics?(
    sessionId: string,
    runId: string,
    metrics: RunTtsMetrics,
  ): void;

  /** État sérialisable d'une session (courante si omise). */
  getState(sessionId?: string): SessionState | undefined;
  /**
   * Liste les sessions persistées (les plus récentes d'abord, plafonnée).
   * La session courante est FUSIONNÉE même si son fichier n'est pas encore
   * écrit (fil neuf sans réponse).
   */
  listSessions(): Promise<SessionInfo[]>;

  /** Renomme une session (titre natif du SDK). Refuse un titre déjà utilisé. */
  renameSession(id: string, title: string): Promise<void>;
  /**
   * Met une session de côté : déplacement HORODATÉ dans un sous-dossier voisin
   * (`conversations-supprimees/`), invisible à la liste et jamais repris — donc
   * RÉCUPÉRABLE à la main. Si la session est la session OUVERTE, le host la
   * détache d'abord (état « aucune conversation ouverte »).
   */
  setAsideSession(id: string): Promise<void>;
  /**
   * SUPPRIME DÉFINITIVEMENT une conversation (fichier JSONL effacé, aucune
   * corbeille, aucune annulation).
   *
   * ⚠️ La MÉMOIRE DURABLE n'est JAMAIS touchée : aucune écriture, aucune
   * suppression de souvenir. On ne supprime qu'un fil.
   * ⚠️ Un run EN COURS sur ce fil est ARRÊTÉ avant l'effacement (sinon le SDK
   * recréerait le fichier supprimé) ; la file d'attente est vidée de même.
   * ⚠️ Vise une conversation PRÉSENTE dans la liste (une mise de côté en sort,
   * donc elle n'est pas supprimable) ; une cible inconnue est refusée.
   */
  deleteSession(id: string): Promise<void>;
  /**
   * COMPACTE À LA DEMANDE une conversation, APRÈS une PASSE DE REMPLISSAGE de
   * mémoire sur la conversation ENTIÈRE (`MemoryPort.onSessionCompact`, attendue).
   *
   * ⚠️ Un échec de la passe de mémoire NE BLOQUE PAS la compaction : le résultat
   * le DIT (`memory.reason = "failed"`) au lieu de le taire.
   * ⚠️ Un run en cours est arrêté (la compaction du SDK a besoin de la main).
   * ⚠️ Lève si la compaction est impossible (fil vide/trop court, déjà compacté,
   * aucun modèle) avec un message en français, jamais un succès vide.
   */
  compactSession(id: string, options?: CompactOptions): Promise<CompactOutcome>;
  /** Chemin du fichier JSONL d'une session (courante ou persistée). */
  sessionFileFor(id: string): Promise<string | undefined>;

  /**
   * Recharge À CHAUD la configuration d'exécution LLM (fournisseur `baseUrl`/
   * `api`, modèle, réflexion). Réécrit `models.json`, rafraîchit le runtime de
   * modèles PARTAGÉ (léger ET lourd) et re-résout le modèle de conversation. Les
   * conversations EN COURS ne sont PAS interrompues : la bascule n'a lieu qu'entre
   * deux runs (au démarrage du run suivant), donc un run en vol se termine avec son
   * fournisseur/modèle d'origine. Optionnel pour rester rétro-compatible avec les
   * doubles de test.
   */
  applyLlmConfig?(options: ApplyLlmConfigOptions): Promise<void>;

  /** Libère le runtime et les abonnements. */
  stop(): Promise<void>;
}

/** Construit le host embarqué v1 (in-process, SDK Pi). */
export function createPiHost(options: PiHostOptions): PiHost {
  return createSdkPiHost(options);
}

export type {
  ApplyLlmConfigOptions,
  CompactOptions,
  CompactOutcome,
  CompactProgress,
  EnsureSessionOptions,
  PiEventListener,
  PiHostOptions,
  RunHandle,
  SendOptions,
  SessionInfo,
  SessionState,
  SourcesDrainPort,
} from "./types.js";
