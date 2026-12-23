/**
 * EXÉCUTEUR D'UN SOUS-AGENT MCP DÉDIÉ — confiée à `src/pi/sdk/**` : c'est le
 * WORKER LOURD existant (`createSdkHeavyWorker`) qui exécute la demande, dans une
 * session ÉPHÉMÈRE, avec les N outils DU SERVEUR et ses propres ports.
 *
 * ⚠️ POURQUOI LE WORKER LOURD, ET PAS UN SECOND MÉCANISME : un sous-agent est
 * déjà ce que le worker lourd sait faire (session éphémère en mémoire = un prompt
 * = une réponse finale, aucun contexte partagé, chien de garde par outil, délai
 * total borné). Ici on ne fait que lui donner :
 *  - l'ALLOWLIST des N outils du serveur (`outils`), donc SON contexte ;
 *  - le PORT restreint à ce serveur (`createMcpTools` sur `port`) ;
 *  - un prompt système qui dit qu'il est l'agent DÉDIÉ de ce serveur.
 *
 * ⚠️ DÉLAIS : un appel MCP peut prendre `DELAI_APPEL_OUTIL_MCP_MS` (150 s,
 * `src/mcp/decouverte.ts`) ; le chien de garde d'un outil est au minimum 16 min
 * (`DEFAULT_TOOL_WATCHDOG_MS`, `heavy-worker.ts`) et le délai d'INACTIVITÉ est
 * SUSPENDU pendant un outil : une demande qui enchaîne plusieurs appels longs
 * n'est donc pas coupée par une borne plus courte que l'outil lui-même.
 *
 * ⚠️ AUCUN REJET : le résultat d'un job est traduit en `ResultatAgentMcp`
 * (`echec: true` + texte LISIBLE), comme les outils MCP directs.
 */

import type { PortOutilsMcp } from "../../mcp/decouverte.js";
import type { ExecuteurAgentMcp, ResultatAgentMcp } from "../../mcp/agent-dedie.js";
import type { HeavyWorker } from "../../delegation/ports.js";
import type { PiLogger, PiThinkingLevel } from "../types.js";
import { createEphemeralSession } from "./session-factory.js";
import { createSdkHeavyWorker } from "./heavy-worker.js";

export interface OptionsAgentMcpExecuteur {
  /** Bot PROPRIÉTAIRE (journal, nom de tâche). */
  readonly botId: string;
  /** Serveur MCP visé (nom déclaré) — le sous-agent ne voit que celui-là. */
  readonly serveur: string;
  /** Noms EXPOSÉS des N outils du serveur (= allowlist de la session du sous-agent). */
  readonly outils: readonly string[];
  /** Port RESTREINT à ce serveur (les N outils, aucun autre serveur). */
  readonly port: PortOutilsMcp;
  /** Prompt système du sous-agent (fonction : recomposé à chaque demande). */
  readonly systemPrompt: string | (() => string);
  /** Modèle du sous-agent (fonction : relu à chaque demande, comme le worker lourd). */
  readonly modelReference: string | (() => string);
  readonly thinking: PiThinkingLevel | (() => PiThinkingLevel);
  readonly idleTimeoutMs: number;
  readonly totalTimeoutMs: number;
  /** Chien de garde par outil (fonction : suit `images.timeoutMs` à chaud). */
  readonly toolWatchdogMs?: number | (() => number);
  readonly cwd: string;
  readonly agentDir: string;
  readonly authPath: string;
  readonly modelsPath: string;
  readonly logger: PiLogger;
  /** Fabrique de session éphémère — injectable pour les TESTS. */
  readonly createSession?: typeof createEphemeralSession;
}

/** Numéro de demande de CE processus : les journaux restent corrélables. */
let compteurDemandes = 0;

/**
 * Construit l'exécuteur de l'outil unique `agent_mcp_<serveur>`.
 *
 * ⚠️ Le worker est construit UNE fois et réutilisé : ses options sont des
 * FONCTIONS (`systemPrompt`, `modelReference`, `thinking`, `tools`, `mcp`), donc
 * une édition de prompt ou de modèle s'applique à la demande SUIVANTE — un worker
 * n'est pas un instantané du jour de sa construction.
 */
export function createAgentMcpExecuteur(config: OptionsAgentMcpExecuteur): ExecuteurAgentMcp {
  const worker: HeavyWorker = createSdkHeavyWorker({
    cwd: config.cwd,
    agentDir: config.agentDir,
    authPath: config.authPath,
    modelsPath: config.modelsPath,
    systemPrompt: config.systemPrompt,
    modelReference: config.modelReference,
    thinking: config.thinking,
    // ⚠️ ALLOWLIST = les N outils DU SERVEUR, rien d'autre. Le SDK filtre les
    // définitions par ces noms : un outil d'un autre serveur ne peut pas exister.
    tools: config.outils,
    // ⚠️ PORT RESTREINT : les définitions d'outils créées sont les N outils de ce
    // serveur, et `appeler` refuse tout autre nom de serveur.
    mcp: () => config.port,
    ...(config.toolWatchdogMs !== undefined ? { toolWatchdogMs: config.toolWatchdogMs } : {}),
    idleTimeoutMs: config.idleTimeoutMs,
    totalTimeoutMs: config.totalTimeoutMs,
    logger: config.logger,
    ...(config.createSession !== undefined ? { createSession: config.createSession } : {}),
  });

  return async (demande, options): Promise<ResultatAgentMcp> => {
    const texte = String(demande ?? "").trim();
    if (texte === "") {
      return {
        echec: true,
        texte: "Aucune demande n'a été transmise à l'agent MCP dédié.",
      };
    }
    const contexte =
      typeof options?.contexte === "string" ? options.contexte.trim() : "";
    compteurDemandes += 1;
    const jobId = `agent-mcp:${config.botId}:${config.serveur}:${compteurDemandes}`;
    const handle = worker.run({
      jobId,
      // ⚠️ La DEMANDE est la tâche ; le CONTEXTE est la note du coordinateur
      // (`composeFirstPrompt`, bornée par `steer.ts` : au-delà, le job REFUSE au
      // lieu de tronquer en silence). Le sous-agent ne voit pas la conversation.
      task: texte,
      ...(contexte !== "" ? { context: contexte } : {}),
      lightSessionId: options?.sessionId ?? "",
      idleTimeoutMs: config.idleTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      origine: "agent_mcp",
    });
    // ⚠️ ANNULATION du tour appelant : elle interrompt le SOUS-AGENT (jamais
    // l'inverse : un tour annulé ne doit pas laisser une session éphémère tourner).
    const signal = options?.signal;
    const annuler = (): void => {
      void handle.cancel().catch(() => undefined);
    };
    if (signal?.aborted === true) annuler();
    else signal?.addEventListener("abort", annuler, { once: true });
    try {
      const resultat = await handle.promise;
      config.logger.info("mcp.agent.resultat", {
        bot: config.botId,
        serveur: config.serveur,
        job: jobId,
        statut: resultat.status,
      });
      if (resultat.status === "completed") {
        const rendu = (resultat.text ?? "").trim();
        return {
          echec: false,
          texte:
            rendu !== ""
              ? rendu
              : "L'agent dédié a terminé sans texte : rien n'a été rapporté.",
        };
      }
      const motif = (resultat.error ?? "").trim();
      const partiel = (resultat.partial ?? "").trim();
      const corps = partiel !== "" ? partiel : motif;
      return {
        echec: true,
        texte:
          `L'agent dédié au serveur MCP « ${config.serveur} » n'a pas abouti ` +
          `(${resultat.status})` +
          (corps !== "" ? ` : ${corps}` : " (aucun détail)"),
      };
    } catch (error) {
      // ⚠️ Filet : le worker ne rejette pas, mais une cause inattendue doit être
      // DITE à l'agent, pas avalée.
      const cause = error instanceof Error ? error.message : String(error);
      config.logger.warn("mcp.agent.echec", {
        bot: config.botId,
        serveur: config.serveur,
        job: jobId,
        error: cause,
      });
      return {
        echec: true,
        texte:
          `L'agent dédié au serveur MCP « ${config.serveur} » n'a pas pu exécuter la ` +
          `demande : ${cause === "" ? "cause inconnue" : cause}`,
      };
    } finally {
      signal?.removeEventListener("abort", annuler);
    }
  };
}
