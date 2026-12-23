/**
 * PRÉPARATION MCP DES BOTS AU DÉMARRAGE (lot 3) — *module PUR* : aucun import du
 * SDK Pi ni de `typebox`, aucun accès disque.
 *
 * ⚠️ CE QUE CE MODULE DÉCIDE, ET POURQUOI ICI :
 *
 *  1. la CAPACITÉ `mcp` d'un bot est le seul interrupteur : un bot sans elle
 *     n'ouvre AUCUNE connexion vers ses serveurs déclarés et n'obtient ZÉRO
 *     outil `mcp_*` (le filtrage `filtrerSelonCapacites` le garantit de son
 *     côté — les deux gardes vont dans le même sens) ;
 *  2. un bot sans serveur déclaré n'ouvre rien non plus (aucun appel réseau) ;
 *  3. la découverte se fait UNE FOIS, au démarrage (`decouverte.ts`), pour tous
 *     les bots à démarrer : c'est ce qui rend l'allowlist de chacun FIGÉE.
 *
 * ⚠️ Ce module est le seul point de la décision « quels outils MCP pour quel
 * bot » : `main()` ne filtre rien lui-même, il lit `outilsParBot` / `services`.
 * Le test de « bot sans capacité ⇒ 0 outil » porte donc sur CETTE fonction, et
 * non sur une reconstitution du câblage.
 */

import type { CapaciteBot } from "../bots/registry.js";

import {
  decouvrirOutilsMcp,
  type EtatServeurMcp,
  type JournalMcp,
  type OptionsDecouverteMcp,
  type ServiceMcp,
  type ServeurMcpDeclare,
} from "./decouverte.js";

/** Capacité qui ouvre les outils MCP (miroir de `CAPACITES_BOT`, registre). */
export const CAPACITE_MCP: CapaciteBot = "mcp";

/** Ce qu'il faut d'un bot pour préparer ses serveurs MCP. */
export interface BotMcpDeclare {
  readonly botId: string;
  /** Capacités RÉELLES du bot (registre, lues au démarrage). */
  readonly capacites: readonly CapaciteBot[];
  /** Serveurs déclarés par CE bot (`mcp.serveurs` de SON overlay). */
  readonly serveurs: readonly ServeurMcpDeclare[];
}

/** Résultat de la préparation, pour tous les bots à démarrer. */
export interface PreparationMcp {
  /** Service MCP d'un bot (port des outils + clients initialisés), par `botId`. */
  readonly services: ReadonlyMap<string, ServiceMcp>;
  /**
   * NOMS EXPOSÉS (`mcp_<serveur>_<outil>` et, pour un serveur en « agent dédié »,
   * `agent_mcp_<serveur>`) par `botId` — contenu de l'allowlist.
   *
   * ⚠️ Un serveur dont la case `agentDedie` est cochée n'apporte PAS ses N noms
   * ici : il apporte UNIQUEMENT le nom de son outil unique. Sinon le bot verrait
   * les N outils ET l'outil unique (deux chemins pour la même action).
   */
  readonly outilsParBot: ReadonlyMap<string, readonly string[]>;
  /** État de la découverte par `botId` (un serveur en échec y figure, avec sa cause). */
  readonly etatParBot: ReadonlyMap<string, readonly EtatServeurMcp[]>;
}

/**
 * Préparation VIDE : aucun bot n'a de serveur MCP (ou la préparation a échoué).
 * Rendue telle quelle, elle donne une allowlist sans aucun `mcp_*` — le
 * démarrage continue, les outils MCP sont simplement absents.
 */
export const PREPARATION_MCP_VIDE: PreparationMcp = {
  services: new Map(),
  outilsParBot: new Map(),
  etatParBot: new Map(),
};

export interface OptionsPreparationMcp {
  readonly bots: readonly BotMcpDeclare[];
  /** Lecture du COFFRE par nom de secret (`undefined` si absent). */
  readonly lireJeton: (nomSecret: string) => string | undefined;
  /** Fabrique de client (tests). Défaut : `creerClientMcp`. */
  readonly creerClient?: OptionsDecouverteMcp["creerClient"];
  /** `fetch` transmis aux clients (tests). */
  readonly fetchImpl?: typeof fetch;
  readonly logger?: JournalMcp;
  readonly delaiDecouverteMs?: number;
  readonly delaiAppelMs?: number;
}

/**
 * Prépare les serveurs MCP de TOUS les bots à démarrer.
 *
 * ⚠️ Ne LÈVE JAMAIS : un serveur en échec est journalisé et porté dans l'état,
 * les autres continuent. Un bot sans capacité `mcp` (ou sans serveur) n'est
 * même pas contacté.
 */
export async function preparerMcpDesBots(
  options: OptionsPreparationMcp,
): Promise<PreparationMcp> {
  const services = new Map<string, ServiceMcp>();
  const outilsParBot = new Map<string, readonly string[]>();
  const etatParBot = new Map<string, readonly EtatServeurMcp[]>();

  const resultats = await Promise.all(
    options.bots.map(async (bot) => {
      const capaciteOuverte = bot.capacites.includes(CAPACITE_MCP);
      if (!capaciteOuverte) {
        options.logger?.debug?.("mcp.preparation.capacite_fermee", {
          bot: bot.botId,
          serveurs: bot.serveurs.length,
        });
        return undefined;
      }
      if (bot.serveurs.length === 0) return undefined;
      const service = await decouvrirOutilsMcp({
        botId: bot.botId,
        serveurs: bot.serveurs,
        lireJeton: options.lireJeton,
        ...(options.creerClient !== undefined ? { creerClient: options.creerClient } : {}),
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.logger !== undefined ? { logger: options.logger } : {}),
        ...(options.delaiDecouverteMs !== undefined
          ? { delaiDecouverteMs: options.delaiDecouverteMs }
          : {}),
        ...(options.delaiAppelMs !== undefined ? { delaiAppelMs: options.delaiAppelMs } : {}),
      });
      return { botId: bot.botId, service };
    }),
  );

  for (const resultat of resultats) {
    if (resultat === undefined) continue;
    const { botId, service } = resultat;
    if (service.outils.length > 0 || service.agentsDedies.length > 0) {
      services.set(botId, service);
      outilsParBot.set(botId, [
        ...service.outils.map((outil) => outil.nom),
        // ⚠️ UN SEUL nom par serveur en « agent dédié » (`agent_mcp_<serveur>`),
        // jamais ses N outils : ils vivent dans le contexte du sous-agent.
        ...service.agentsDedies.map((agent) => agent.nom),
      ]);
    }
    etatParBot.set(botId, service.etat);
  }

  return { services, outilsParBot, etatParBot };
}
