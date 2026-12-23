/**
 * NOM des outils MCP exposés au modèle (lot 1 — *module PUR*, aucun accès réseau,
 * aucun import SDK/typebox).
 *
 * ⚠️ RÈGLE UNIQUE, la même que `PREFIXE_OUTIL_MCP` (`src/llm/tool-policy.ts`) :
 *
 *   `mcp_<serveur>_<outil>`
 *
 *  - le préfixe `mcp_` ouvre la capacité `mcp` par PRÉFIXE
 *    (`OUTILS_DES_CAPACITES.mcp.prefixes`) : aucun outil écrit à la main ne
 *    commence par `mcp`, donc aucun outil MCP ne peut usurper un outil maison ;
 *  - les deux parties sont des SLUGS `[a-z0-9_]` : un nom d'outil MCP peut
 *    contenir des tirets, des majuscules ou des accents (le serveur est libre),
 *    le nom d'outil exposé au modèle, lui, reste un identifiant simple ;
 *  - un tiret du nom de serveur (`comfy-local`, autorisé par le schéma
 *    `mcp.serveurs[].nom`) devient `_` : le nom exposé est `mcp_comfy_local_…`.
 *
 * ⚠️ PIÈGE ASSUMÉ : deux serveurs `a-b` et `a_b` donnent le MÊME slug. Le schéma
 * du nom de serveur (`[a-z0-9-]`) interdit le `_`, donc le cas ne peut pas venir
 * de la configuration ; c'est au lot 3 de refuser deux serveurs dont le slug
 * coïncide s'il en accepte un jour un autre motif.
 */

/** Préfixe des outils venus d'un serveur MCP (miroir de `PREFIXE_OUTIL_MCP`). */
export const PREFIXE_NOM_OUTIL_MCP = "mcp_";

/**
 * Préfixe de l'outil UNIQUE d'un serveur en « agent dédié » (miroir de
 * `PREFIXE_AGENT_MCP`, `src/llm/tool-policy.ts`).
 *
 * ⚠️ Il ne commence pas par `mcp_` À DESSEIN : un « agent dédié » n'est PAS un
 * outil du serveur, c'est l'outil qui fait EXÉCUTER le serveur par un sous-agent.
 * Deux familles, deux préfixes — le nom dit lequel des deux chemins a été retenu
 * par la case `agentDedie` du serveur.
 */
export const PREFIXE_AGENT_MCP = "agent_mcp_";

/**
 * SLUG d'un fragment de nom d'outil : `[a-z0-9_]+`.
 *
 * Minuscules, accents retirés, tout ce qui n'est ni lettre, ni chiffre, ni `_`
 * devient `_` (répétés fusionnés, bords retirés).
 *
 * ⚠️ Ne JAMAIS inventer un nom : un slug vide produirait un nom d'outil
 * ambigu (`mcp_<serveur>_` sans outil, ou `mcp_<outil>` sans serveur), voire
 * une COLLISION entre deux outils.
 */
export function slugOutilMcp(valeur: string): string {
  const brut = String(valeur ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (brut === "") {
    throw new Error(
      `Nom de serveur ou d'outil MCP inutilisable pour un nom d'outil : ${JSON.stringify(valeur)}`,
    );
  }
  return brut;
}

/**
 * Nom exposé au modèle pour un outil d'un serveur MCP :
 * `mcp_<serveur>_<outil>`.
 *
 * @param serveur Nom du serveur tel que déclaré (`mcp.serveurs[].nom`, ex. `comfy-local`).
 * @param outil   Nom BRUT de l'outil côté serveur (ex. `server_info`).
 */
export function nomOutilMcp(serveur: string, outil: string): string {
  return `${PREFIXE_NOM_OUTIL_MCP}${slugOutilMcp(serveur)}_${slugOutilMcp(outil)}`;
}

/**
 * Nom exposé au modèle de l'outil UNIQUE d'un serveur en « agent dédié » :
 * `agent_mcp_<serveur>` (case `agentDedie` cochée pour ce serveur).
 *
 * ⚠️ Le même slug de serveur que `nomOutilMcp` : deux serveurs `a-b` et `a_b`
 * donneraient le même nom, cas impossible depuis le schéma `[a-z0-9-]`.
 */
export function nomAgentMcp(serveur: string): string {
  return `${PREFIXE_AGENT_MCP}${slugOutilMcp(serveur)}`;
}
