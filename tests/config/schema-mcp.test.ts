/**
 * Champ `mcp.serveurs` du schéma de configuration (lot 2, 2026-12-15).
 *
 * Ce que ce fichier verrouille :
 *  ① la clé existe, en portée `bot`, `type: "liste"`, `apply: "hot"` — la liste
 *    des serveurs MCP appartient à UN bot et s'applique à chaud ;
 *  ② DEUX champs par serveur, et RIEN D'AUTRE : `nom` (identifiant unique) et
 *    `url` (URL http/https complète) — le JETON vit au coffre
 *    (`YUKI_MCP_<BOT>__<SERVEUR>`), jamais dans `config.json` ;
 *  ③ validation : nom unique par bot, url valide, doublons et propriétés
 *    inconnues REFUSÉS (jamais ignorés en silence) ;
 *  ④ normalisation : la valeur stockée est une chaîne JSON canonique, donc
 *    identique quel que soit le chemin d'écriture (tableau JSON ou chaîne).
 *
 * ⚠️ Échoue sans le code : la clé `mcp.serveurs` n'existe pas dans
 * `CONFIG_SCHEMA` (validation `Unknown field`).
 */

import { describe, expect, it } from "vitest";

import {
  CONFIG_SCHEMA,
  validateField,
  type FieldDescriptor,
} from "../../src/config/schema.js";

/** Liste valide minimale réutilisée par plusieurs cas. */
const LISTE_VALIDE = [
  { nom: "comfyui", url: "https://comfy.exemple.fr/mcp" },
  { nom: "notes", url: "http://127.0.0.1:8765/mcp" },
];

describe("① `mcp.serveurs` : une liste PAR BOT, appliquée à chaud", () => {
  it("la clé existe avec `scope: bot`, `type: liste`, `apply: hot`, défaut vide", () => {
    const descriptor = CONFIG_SCHEMA["mcp.serveurs"] as FieldDescriptor | undefined;
    expect(descriptor).toBeDefined();
    expect(descriptor?.scope).toBe("bot");
    expect(descriptor?.type).toBe("liste");
    expect(descriptor?.apply).toBe("hot");
    expect(descriptor?.default).toBe("");
    // ⚠️ `env` INTERDIT sur une clé de bot (garde de compilation, doublée ici).
    expect(descriptor?.env).toBeUndefined();
  });

  it("la liste VIDE est valide (défaut d'un bot qui ne déclare aucun serveur)", () => {
    expect(validateField("mcp.serveurs", "")).toEqual({ ok: true, value: "[]" });
    expect(validateField("mcp.serveurs", [])).toEqual({ ok: true, value: "[]" });
  });
});

describe("② deux champs par serveur, et rien d'autre", () => {
  it("les champs déclarés sont EXACTEMENT `nom` et `url`", () => {
    const descriptor = CONFIG_SCHEMA["mcp.serveurs"] as FieldDescriptor;
    const items = descriptor.items ?? [];
    expect(items.map((champ) => champ.cle)).toEqual(["nom", "url"]);
    const nom = items.find((champ) => champ.cle === "nom");
    const url = items.find((champ) => champ.cle === "url");
    expect(nom).toMatchObject({ type: "string", identifiant: true, unique: true, requis: true });
    expect(url).toMatchObject({ type: "string", httpUrl: true, requis: true });
    // ⚠️ AUCUN champ `jeton`/`token`/`secret` dans le schéma : le jeton va au
    // coffre (`src/mcp/jetons.ts`), sinon il serait publié en clair dans
    // `GET /api/bots/<id>/config`, qui sert la liste entière pour l'édition.
    for (const champ of items) {
      expect(champ, champ.cle).not.toHaveProperty("secret");
      expect(["jeton", "token", "apiKey", "secret"], champ.cle).not.toContain(champ.cle);
    }
  });

  it("une propriété non déclarée est REFUSÉE (`unknown_item_field`)", () => {
    const resultat = validateField("mcp.serveurs", [
      { nom: "comfyui", url: "https://comfy.exemple.fr/mcp", jeton: "en-clair" },
    ]);
    expect(resultat.ok).toBe(false);
    expect(resultat.ok === false ? resultat.code : "").toBe("unknown_item_field");
  });
});

describe("③ validation : nom unique par bot, url valide", () => {
  it("une liste valide se normalise (chaîne JSON canonique, ordre des clés déclaré)", () => {
    const resultat = validateField("mcp.serveurs", [
      { url: "https://comfy.exemple.fr/mcp", nom: "comfyui" },
      { nom: "notes", url: "http://127.0.0.1:8765/mcp" },
    ]);
    expect(resultat.ok).toBe(true);
    // L'ordre des clés suit la DÉCLARATION (`nom` puis `url`), pas la saisie.
    expect(resultat.ok === true ? resultat.value : "").toBe(
      JSON.stringify([
        { nom: "comfyui", url: "https://comfy.exemple.fr/mcp" },
        { nom: "notes", url: "http://127.0.0.1:8765/mcp" },
      ]),
    );
  });

  it("la MÊME valeur relue depuis le store (chaîne JSON) donne le même résultat", () => {
    const depuisTableau = validateField("mcp.serveurs", LISTE_VALIDE);
    const depuisChaine = validateField("mcp.serveurs", JSON.stringify(LISTE_VALIDE));
    expect(depuisChaine).toEqual(depuisTableau);
  });

  it("un NOM EN DOUBLE est refusé (`duplicate_id`)", () => {
    const resultat = validateField("mcp.serveurs", [
      { nom: "comfyui", url: "https://a.exemple.fr/mcp" },
      { nom: "comfyui", url: "https://b.exemple.fr/mcp" },
    ]);
    expect(resultat.ok).toBe(false);
    expect(resultat.ok === false ? resultat.code : "").toBe("duplicate_id");
  });

  it("un NOM qui n'est pas un identifiant est refusé (`invalid_id`)", () => {
    for (const nom of ["ComfyUI", "mon serveur", "comfy_ui", "-x", ""]) {
      const resultat = validateField("mcp.serveurs", [
        { nom, url: "https://comfy.exemple.fr/mcp" },
      ]);
      expect(resultat.ok, nom).toBe(false);
    }
    // Le motif accepté est celui des identifiants du schéma : minuscules, chiffres,
    // tirets (`[a-z0-9][a-z0-9-]{0,63}`).
    expect(validateField("mcp.serveurs", [{ nom: "comfy-ui-2", url: "https://x.fr/mcp" }]).ok).toBe(
      true,
    );
  });

  it("une URL qui n'est pas http(s) complète est refusée (`invalid_url`)", () => {
    for (const url of [
      "",
      "comfy.exemple.fr/mcp",
      "ftp://comfy.exemple.fr/mcp",
      "javascript:alert(1)",
      "/mcp",
    ]) {
      const resultat = validateField("mcp.serveurs", [{ nom: "comfyui", url }]);
      expect(resultat.ok, url).toBe(false);
    }
    // Requis : une URL absente est refusée (`empty_value`).
    const sansUrl = validateField("mcp.serveurs", [{ nom: "comfyui" }]);
    expect(sansUrl.ok).toBe(false);
    expect(sansUrl.ok === false ? sansUrl.code : "").toBe("empty_value");
  });

  it("un élément qui n'est pas un objet est refusé", () => {
    for (const element of ["comfyui", 42, ["comfyui"], null]) {
      expect(validateField("mcp.serveurs", [element]).ok, JSON.stringify(element)).toBe(false);
    }
  });
});
