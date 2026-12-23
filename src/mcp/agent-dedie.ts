/**
 * AGENT DÉDIÉ PAR SERVEUR MCP — *module PUR* : aucun import du SDK Pi ni de
 * `typebox`, aucun accès réseau, aucun accès disque.
 *
 * ⚠️ CE QUE CE MODULE DÉCIDE, ET POURQUOI ICI :
 *
 *  1. un serveur dont la case `agentDedie` est COCHÉE n'expose PAS ses N outils
 *     au bot : il expose UN outil unique `agent_mcp_<serveur>` (`noms.ts`) qui
 *     prend une demande en langage naturel et la fait exécuter par un
 *     sous-agent dédié — le worker lourd (`createSdkHeavyWorker`), dans son
 *     propre contexte, avec les N outils DU SERVEUR ;
 *  2. la DESCRIPTION de cet outil unique dit ce que le serveur sait faire :
 *     elle est construite depuis les GROUPES d'outils annoncés par `tools/list`
 *     (préfixe du nom de l'outil : `workflow_actif` → groupe `workflow`), jamais
 *     par l'énumération des N noms — c'est ce qui la rend lisible pour un modèle
 *     qui doit décider QUAND l'appeler ;
 *  3. la CONSIGNE du sous-agent (bloc de son prompt système) — il ne voit ni la
 *     conversation, ni le bot, seulement la demande et le contexte transmis.
 *
 * ⚠️ La case est une dimension PAR SERVEUR (`mcp.serveurs[].agentDedie`, portée
 * `bot`) : décochée (défaut), le comportement reste celui du lot 3 (les N outils
 * `mcp_<serveur>_<outil>` exposés directement). Il n'y a AUCUNE seconde source :
 * la découverte (`decouverte.ts`) lit cette case et décide, ici, de ce que le
 * modèle voit.
 */

import type { PortOutilsMcp } from "./decouverte.js";

/** Un groupe d'outils d'un serveur MCP (préfixe de nom + nombre d'outils). */
export interface GroupeOutilsMcp {
  /** Préfixe du nom d'outil côté serveur (ex. `workflow` pour `workflow_actif`). */
  readonly nom: string;
  /** Nombre d'outils de ce groupe annoncés par `tools/list`. */
  readonly nombre: number;
}

/** Outil minimal attendu : son nom BRUT côté serveur (`OutilMcpExpose.outil`). */
export interface OutilNommeMcp {
  readonly outil: string;
}

/**
 * GROUPES d'outils d'un serveur MCP, dans l'ordre de première apparition.
 *
 * ⚠️ Règle UNIQUE : le groupe est le premier segment du nom brut, séparé par
 * `_` (`workflow_actif` → `workflow`, `node_add` → `node`, `server_info` →
 * `server`). Un nom sans `_` est son propre groupe. Aucune table écrite à la main
 * ne peut énumérer les outils d'un serveur inconnu : le préfixe est la seule
 * classification qui ne mente pas.
 */
export function groupesOutilsMcp(outils: readonly OutilNommeMcp[]): GroupeOutilsMcp[] {
  const groupes = new Map<string, number>();
  for (const outil of outils) {
    const brut = String(outil.outil ?? "").trim();
    if (brut === "") continue;
    const separateur = brut.indexOf("_");
    const nom = (separateur > 0 ? brut.slice(0, separateur) : brut).toLowerCase();
    groupes.set(nom, (groupes.get(nom) ?? 0) + 1);
  }
  return [...groupes.entries()].map(([nom, nombre]) => ({ nom, nombre }));
}

/**
 * DESCRIPTION de l'outil unique `agent_mcp_<serveur>` : ce que le serveur sait
 * faire, par GROUPES (jamais les N noms d'outils), et ce qu'il faut mettre dans
 * `demande` / `contexte`.
 *
 * ⚠️ Elle est lue par le MODÈLE au moment de choisir son outil : sans les
 * groupes, il ne saurait pas quand l'appeler (le nom du serveur seul ne dit rien).
 * ⚠️ `tools/list` peut n'annoncer AUCUN groupe exploitable (serveur muet, noms
 * vides) : la description ne tombe jamais sur « les 0 outils » — elle dit
 * franchement qu'aucun groupe n'a été annoncé, et garde la notice d'usage.
 */
export function descriptionAgentMcp(
  serveur: string,
  outils: readonly OutilNommeMcp[],
): string {
  const groupes = groupesOutilsMcp(outils);
  const total = groupes.reduce((somme, groupe) => somme + groupe.nombre, 0);
  // ⚠️ L'USAGE (« demande » / « contexte ») est écrit AVANT la liste des groupes
  // et de façon INCONDITIONNELLE : c'est la seule notice que le modèle lit au
  // moment de choisir l'outil, et elle doit tenir même sans groupes (fallback).
  const usage =
    "Comment l'appeler : « demande » = ce que tu veux OBTENIR, en langage naturel " +
    "(le sous-agent choisit les outils et leurs arguments) ; « contexte » = les faits " +
    "déjà connus (identifiants, chemins, valeurs) — le sous-agent ne voit pas la " +
    "conversation, donc ce que tu n'écris pas dans « contexte » lui est inconnu.";
  if (groupes.length === 0) {
    return (
      `Fait exécuter une demande par l'AGENT DÉDIÉ au serveur MCP « ${serveur} » : ` +
      "c'est le SEUL moyen d'agir sur ce serveur — ses outils ne sont pas exposés " +
      "ici, ils sont utilisés par le sous-agent dans son propre contexte. " +
      "Le serveur n'a annoncé aucun groupe d'outils exploitable : dis quand même ce " +
      "que tu veux obtenir, l'agent dédié verra la liste réelle des outils du serveur. " +
      usage
    );
  }
  const detail = groupes.map((groupe) => `${groupe.nom} (${groupe.nombre})`).join(", ");
  return (
    `Fait exécuter une demande par l'AGENT DÉDIÉ au serveur MCP « ${serveur} » : ` +
    "c'est le SEUL moyen d'agir sur ce serveur — " +
    `ses ${total} outils ne sont pas exposés ici, ils sont utilisés par le sous-agent ` +
    "dans son propre contexte. " +
    "Ce que le serveur sait faire, par groupes d'outils (préfixe des noms d'outils " +
    `du serveur) : ${detail}. ` +
    usage
  );
}

/**
 * CONSIGNE du sous-agent dédié (bloc ajouté à son prompt système).
 *
 * ⚠️ Le sous-agent ne voit NI la conversation NI le bot : ce bloc lui dit ce
 * qu'il est, ce qu'il a le droit d'utiliser (les outils de CE serveur seulement),
 * et ce qu'il doit rendre (un résultat LISIBLE — personne ne verra ses appels).
 */
export function consigneAgentMcp(
  serveur: string,
  outils: readonly OutilNommeMcp[],
): string {
  const groupes = groupesOutilsMcp(outils);
  const detail =
    groupes.length > 0
      ? groupes.map((groupe) => `${groupe.nom} (${groupe.nombre})`).join(", ")
      : "aucun";
  return [
    "<agent_dedie>",
    `Tu es l'agent DÉDIÉ au serveur MCP « ${serveur} ».`,
    "Tu ne disposes que des outils de CE serveur (groupes : " + detail + ") : " +
      "aucun autre outil ne t'est ouvert.",
    "Tu ne vois pas la conversation qui t'a mandaté : la demande et le contexte " +
      "transmis sont tout ce que tu sais. Si une information manque pour agir sans " +
      "risque, dis-le au lieu de la deviner.",
    "Rends un résultat LISIBLE et concis : ce que tu as fait, ce que tu as obtenu, " +
      "et ce qui a échoué le cas échéant (personne ne voit tes appels d'outils).",
    "</agent_dedie>",
  ].join("\n");
}

/**
 * Résultat d'UN appel du sous-agent dédié.
 *
 * ⚠️ Aucun rejet : un échec du sous-agent est un RÉSULTAT lisible
 * (`echec: true` + `texte`), comme pour les outils MCP (`src/pi/sdk/mcp-tools.ts`).
 */
export interface ResultatAgentMcp {
  /** Texte rendu au bot (jamais vide). */
  readonly texte: string;
  /** Vrai si la demande n'a pas abouti (sous-agent en échec, annulé, délai). */
  readonly echec: boolean;
}

/** Contexte facultatif transmis au sous-agent (il ne voit pas la conversation). */
export interface OptionsAppelAgentMcp {
  /** Note de contexte (faits, chemins, identifiants) — bornée par `steer.ts`. */
  readonly contexte?: string;
  /** Session légère propriétaire (corrélation, journal). */
  readonly sessionId?: string;
  /** Annulation du tour appelant : interrompt le sous-agent. */
  readonly signal?: AbortSignal;
}

/** Exécuteur d'UNE demande par le sous-agent dédié à un serveur. */
export type ExecuteurAgentMcp = (
  demande: string,
  options?: OptionsAppelAgentMcp,
) => Promise<ResultatAgentMcp>;

/**
 * Port de l'outil unique `agent_mcp_<serveur>` : ce que la façade du host
 * (`src/pi/sdk/mcp-agent-tools.ts`) traduit en définition d'outil.
 */
export interface PortAgentMcp {
  /** Nom EXPOSÉ au modèle (`agent_mcp_<serveur>`). */
  readonly nom: string;
  /** Nom du serveur TEL QUE DÉCLARÉ. */
  readonly serveur: string;
  /** Description lue par le modèle (`descriptionAgentMcp`). */
  readonly description: string;
  /** Noms EXPOSÉS des N outils du serveur (= allowlist du sous-agent). */
  readonly outils: readonly string[];
  readonly executer: ExecuteurAgentMcp;
}

/**
 * Serveur déclaré avec la case « via un agent dédié » ET découvert avec succès :
 * ce que la découverte rend au câblage pour construire l'outil unique.
 */
export interface AgentMcpDedie {
  /** Nom EXPOSÉ au modèle (`agent_mcp_<serveur>`). */
  readonly nom: string;
  /** Nom du serveur TEL QUE DÉCLARÉ. */
  readonly serveur: string;
  /** Description de l'outil unique (groupes d'outils du serveur). */
  readonly description: string;
  /**
   * Consigne du SOUS-AGENT dédié (bloc de son prompt système), construite depuis
   * les noms BRUTS des outils : les groupes ne peuvent pas être déduits des noms
   * exposés (`mcp_<serveur>_<outil>` les met tous dans le groupe `mcp`).
   */
  readonly consigne: string;
  /** Noms EXPOSÉS des N outils du serveur (allowlist du sous-agent). */
  readonly outils: readonly string[];
  /**
   * Port RESTREINT à ce seul serveur (`outils` = les N du serveur, `appeler`
   * refuse tout autre nom de serveur) : le sous-agent ne peut pas atteindre un
   * autre serveur du bot.
   */
  readonly port: PortOutilsMcp;
}
