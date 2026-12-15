/**
 * Yuki — NOMS DES JETONS DE SERVEURS MCP PAR BOT (logique PURE, sans DOM).
 *
 * ⚠️ COPIE ASSUMÉE de `nomSecretMcp` / `slugSecretMcp` (`src/mcp/jetons.ts`) : ce
 * fichier est du JavaScript servi tel quel, il ne peut pas importer un module
 * TypeScript du serveur. La règle est verrouillée par un test qui COMPARE les deux
 * (`tests/ui/mcp-bot.test.ts`) : renommer l'un sans l'autre ferait écrire un jeton
 * que le serveur ne lirait jamais.
 *
 * Règle unique : `YUKI_MCP_<BOT>__<SERVEUR>`, les deux parties en slug
 * `[A-Z0-9_]+` (les noms du coffre sont en majuscules, et un tiret du slug de bot
 * ne peut pas être confondu avec le séparateur `__`).
 *
 * Aucune injection de markup, aucun style : ce module ne touche pas au DOM.
 */

/** Préfixe commun des jetons de serveurs MCP (la constante du coffre porte le `_`). */
export const PREFIXE_SECRET_MCP = "YUKI_MCP_";

/** Séparateur propriétaire/serveur : impossible dans un slug (`__`). */
export const SEPARATEUR_SECRET_MCP = "__";

/**
 * SLUG d'un nom de coffre : `[A-Z0-9_]+` (même algorithme que le serveur).
 *
 * @param {string} valeur
 * @returns {string}
 */
export function slugSecretMcp(valeur) {
  const brut = String(valeur ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  // ⚠️ Ne JAMAIS inventer un nom : un slug vide produirait un nom invalide pour le
  // coffre, ou deux serveurs qui partageraient le même secret.
  if (brut === "") {
    throw new Error(
      `Nom de serveur ou de bot inutilisable pour le coffre : ${JSON.stringify(valeur)}`,
    );
  }
  return brut;
}

/**
 * Nom de secret du jeton d'un serveur MCP pour un bot :
 * `YUKI_MCP_<BOT>__<SERVEUR>`.
 *
 * @param {string} botId
 * @param {string} serveur nom du serveur déclaré (`mcp.serveurs[].nom`).
 * @returns {string}
 */
export function nomSecretMcpBot(botId, serveur) {
  return (
    `${PREFIXE_SECRET_MCP}${slugSecretMcp(botId)}` +
    `${SEPARATEUR_SECRET_MCP}${slugSecretMcp(serveur)}`
  );
}
