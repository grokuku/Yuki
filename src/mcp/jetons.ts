/**
 * JETONS DES SERVEURS MCP PAR BOT (lot 2 — *module PUR*, aucun accès réseau, aucun
 * import SDK/typebox).
 *
 * ⚠️ CE QUE CE MODULE FIXE — une seule règle de nommage, pour le serveur ET pour
 * l'interface :
 *
 *   `YUKI_MCP_<BOT>__<SERVEUR>`
 *
 *  - le préfixe `YUKI_MCP_` est RÉSERVÉ dans le coffre
 *    (`SECRET_NAME_PATTERN`, `src/secrets/references.ts`) : un jeton de serveur
 *    MCP n'est donc jamais confondu avec un autre secret, et il n'est PAS
 *    référençable dans une commande (`isSecretReferenceName` exige
 *    `YUKI_SECRET_`) ;
 *  - les DEUX parties sont des SLUGS `[A-Z0-9_]+` : les noms du coffre sont en
 *    majuscules, et un tiret du slug de bot (`bot-de-test`) ne peut pas être
 *    confondu avec le séparateur `__` ;
 *  - **un nom par (bot, serveur)** : deux bots qui déclarent le même serveur ont
 *    DEUX jetons distincts — aucun bot ne peut lire le jeton d'un autre.
 *
 * ⚠️ Même convention que les jetons de discussion par bot
 * (`YUKI_CHAT_<BOT>__<PLATEFORME>`, `src/chat/jetons-bot.ts`) : une seule règle
 * de nommage dans tout le coffre.
 */

import { MCP_TOKEN_NAME_PREFIX } from "../secrets/references.js";

/**
 * Préfixe commun des jetons de serveurs MCP : `YUKI_MCP` (la constante du coffre
 * `MCP_TOKEN_NAME_PREFIX` porte en plus le `_` qui joint le nom du bot).
 */
export const PREFIXE_SECRET_MCP = MCP_TOKEN_NAME_PREFIX.replace(/_+$/u, "");

/** Séparateur propriétaire/serveur : impossible dans un slug (`__`). */
export const SEPARATEUR_SECRET_MCP = "__";

/**
 * SLUG d'un nom de coffre : `[A-Z0-9_]+`.
 *
 * Majuscules, accents retirés, tout ce qui n'est ni lettre, ni chiffre, ni `_`
 * devient `_` (les `_` répétés sont fusionnés, les bords retirés). Les slugs de
 * bot et de serveur sont déjà validés en minuscules par le registre et le schéma
 * (`[a-z0-9-]`), mais la règle est écrite ici pour rester vraie même si une
 * valeur arrive d'ailleurs (un nom de serveur recopié à la main).
 */
export function slugSecretMcp(valeur: string): string {
  const brut = String(valeur ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  // ⚠️ Ne JAMAIS inventer un nom : un slug vide produirait `YUKI_MCP_<BOT>__` (nom
  // invalide pour le coffre) ou, pire, deux serveurs qui partageraient le même
  // secret. L'appelant doit refuser la valeur AVANT (le schéma le fait déjà).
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
 */
export function nomSecretMcp(botId: string, serveur: string): string {
  return (
    `${PREFIXE_SECRET_MCP}_${slugSecretMcp(botId)}` +
    `${SEPARATEUR_SECRET_MCP}${slugSecretMcp(serveur)}`
  );
}
