/**
 * NOMS DES SECRETS DES SERVEURS MCP PAR BOT (lot 2, 2026-12-15).
 *
 * Règle unique, pour le serveur ET pour l'interface :
 *
 *   `YUKI_MCP_<BOT>__<SERVEUR>`   (parties en slug `[A-Z0-9_]+`)
 *
 * Ce que ce fichier verrouille :
 *  ① le nom calculé est un nom de secret VALIDE pour le coffre (préfixe réservé
 *    `YUKI_MCP_`), et n'est JAMAIS une référence de commande ;
 *  ② le slug est `[A-Z0-9_]+` : majuscules, tirets et espaces deviennent `_`, les
 *    `_` répétés fusionnent, les bords sont retirés ;
 *  ③ un nom par (bot, serveur) : deux bots ne partagent JAMAIS un jeton ;
 *  ④ le slug serveur est le même que celui de l'interface
 *    (`public/ui/jetons-mcp-bot.js`) — sinon l'écran écrirait un jeton que le
 *    serveur ne lirait jamais.
 *
 * ⚠️ Échoue sans le code : `src/mcp/jetons.ts` n'existe pas.
 */

import { describe, expect, it } from "vitest";

import { nomSecretMcp, slugSecretMcp, PREFIXE_SECRET_MCP } from "../../src/mcp/jetons.js";
import { isValidSecretName, isSecretReferenceName } from "../../src/secrets/references.js";
import { nomSecretMcpBot } from "../../public/ui/jetons-mcp-bot.js";

const MOTIF_SLUG = /^[A-Z0-9_]+$/;

describe("① le nom est VALIDE pour le coffre", () => {
  it("`YUKI_MCP_<BOT>__<SERVEUR>` est un nom de secret accepté", () => {
    const nom = nomSecretMcp("granolaf", "comfyui");
    expect(nom).toBe("YUKI_MCP_GRANOLAF__COMFYUI");
    expect(isValidSecretName(nom)).toBe(true);
    // ⚠️ Ce n'est PAS une référence de commande : le jeton d'un serveur MCP n'a
    // rien à faire dans une ligne de commande (seul `YUKI_SECRET_` l'est).
    expect(isSecretReferenceName(nom)).toBe(false);
  });

  it("le préfixe est bien `YUKI_MCP_` (une seule source de vérité avec le coffre)", () => {
    expect(PREFIXE_SECRET_MCP).toBe("YUKI_MCP");
    expect(nomSecretMcp("yuki", "notes").startsWith("YUKI_MCP_")).toBe(true);
  });
});

describe("② slug `[A-Z0-9_]+`", () => {
  it("majuscules, tirets → `_`, accents retirés, bords nettoyés", () => {
    expect(slugSecretMcp("granolaf")).toBe("GRANOLAF");
    expect(slugSecretMcp("bot-de-test")).toBe("BOT_DE_TEST");
    expect(slugSecretMcp("comfyui")).toBe("COMFYUI");
    expect(slugSecretMcp("comfy ui")).toBe("COMFY_UI");
    expect(slugSecretMcp("  --comfy--ui--  ")).toBe("COMFY_UI");
    expect(slugSecretMcp("café-2")).toBe("CAFE_2");
    for (const valeur of ["granolaf", "bot-de-test", "café-2", "a--b", "___x___"]) {
      expect(slugSecretMcp(valeur), valeur).toMatch(MOTIF_SLUG);
    }
  });

  it("un slug VIDE ne fabrique pas un nom : erreur explicite", () => {
    // ⚠️ Un repli silencieux produirait `YUKI_MCP_<BOT>__` (nom invalide) ou, pire,
    // deux serveurs qui partageraient le même secret.
    for (const valeur of ["", "   ", "---", "..."]) {
      expect(() => slugSecretMcp(valeur), valeur).toThrow(/inutilisable/);
    }
  });
});

describe("③ un nom par (bot, serveur)", () => {
  it("deux bots, deux jetons — et le séparateur n'est jamais dans un slug", () => {
    const a = nomSecretMcp("granolaf", "comfyui");
    const b = nomSecretMcp("kohai", "comfyui");
    expect(a).not.toBe(b);
    // Le séparateur `__` est STRUCTUREL : aucune partie ne peut en contenir.
    expect(slugSecretMcp("bot-de-test")).not.toContain("__");
    expect(nomSecretMcp("bot-de-test", "comfy-ui")).toBe("YUKI_MCP_BOT_DE_TEST__COMFY_UI");
  });

  it("le slug du bot correspond à celui des jetons de discussion (même convention)", () => {
    // `YUKI_CHAT_<BOT>__<PLATEFORME>` porte le même slug de bot : une seule règle
    // de nommage dans tout le coffre.
    expect(slugSecretMcp("bot-de-test")).toBe("BOT_DE_TEST");
  });
});

describe("④ interface et serveur calculent le MÊME nom", () => {
  it("`public/ui/jetons-mcp-bot.js` rend exactement le nom du serveur", () => {
    for (const botId of ["granolaf", "yuki", "bot-de-test", "Bot2"]) {
      for (const serveur of ["comfyui", "comfy-ui", "notes", "mon serveur"]) {
        expect(nomSecretMcpBot(botId, serveur), `${botId}/${serveur}`).toBe(
          nomSecretMcp(botId, serveur),
        );
      }
    }
  });
});
