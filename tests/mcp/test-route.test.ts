/**
 * LOT 4 (2026-12-15) — BOUTON « TESTER » ET ÉTAT MCP : le serveur.
 *
 * Ce que ce fichier PROUVE, contre un VRAI faux serveur MCP local (`node:http`)
 * et par la VRAIE route (`handleConfigRequest`) :
 *  ① `testerServeurMcp` fait `initialize` + `tools/list` et rend joignable,
 *    nombre d'outils et noms exposés — SANS dépendre de l'état du host ;
 *  ② serveur injoignable / muet / jeton absent ⇒ résultat TYPÉ et message
 *    LISIBLE, jamais une exception, et la durée est bornée ;
 *  ③ le JETON n'apparaît NI dans le résultat du test, NI dans la réponse de la
 *    route `POST /api/bots/<id>/mcp/test`, NI dans celle de `GET …/mcp` ;
 *  ④ la route `POST …/mcp/test` n'accepte qu'un NOM (l'URL vient de la config du
 *    bot), exige `X-Yuki-Config: 1`, refuse un serveur non déclaré (404) et
 *    répond `503` quand l'instance n'a pas de client MCP ;
 *  ⑤ `GET …/mcp` ne renvoie jamais le jeton (état produit par une découverte
 *    réelle dont le serveur a REFLÉTÉ le jeton dans son message d'erreur).
 *
 * ⚠️ `main()` de `src/index.ts` n'est JAMAIS exécuté ici : aucun gateway, aucun
 * host Pi, aucune base. Les routes sont appelées directement.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CAPACITES_BOT, type BotRecord, type RegistreBots } from "../../src/bots/registry.js";
import { loadEnv } from "../../src/config/env.js";
import { createConfigRuntime } from "../../src/config/runtime.js";
import { ConfigStore } from "../../src/config/store.js";
import { handleConfigRequest } from "../../src/gateway/routes/config.js";
import {
  DELAI_DECOUVERTE_MCP_MS,
  nomSecretMcp,
  testerServeurMcp,
} from "../../src/mcp/index.js";
import { createLogger } from "../../src/observability/logger.js";

/** Jeton de test : sa présence dans une réponse fait ÉCHOUER le test. */
const JETON = "jeton-mcp-lot4-0123456789abcdef";

const BOT = "granolaf";
const ECRITURE = { "x-yuki-config": "1", "content-type": "application/json" };

// ─── Faux serveur MCP ──────────────────────────────────────────────────────

interface FauxServeur {
  url: string;
  fermer: () => Promise<void>;
}

const serveurs: FauxServeur[] = [];
const racines: string[] = [];

afterEach(async () => {
  for (const serveur of serveurs.splice(0)) await serveur.fermer();
  for (const racine of racines.splice(0)) rmSync(racine, { recursive: true, force: true });
});

function repondreJson(res: ServerResponse, corps: unknown, statut = 200): void {
  res.writeHead(statut, { "content-type": "application/json" });
  res.end(JSON.stringify(corps));
}

const OUTILS_ANNONCES = [
  {
    name: "server_info",
    description: "Identité et état de la passerelle MCP.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "creer_image_test",
    description: "Génère une image de test (outil de démonstration).",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
  },
];

interface OptionsServeur {
  /**
   * Statut HTTP opposé à `initialize` (défaut : 200). Le corps REFLÈTE l'en-tête
   * `Authorization` reçu — c'est ce qui permet de prouver que le jeton est masqué.
   */
  statutInitialize?: number;
  /** N'oppose jamais de réponse (délai de découverte). */
  muet?: boolean;
  outils?: typeof OUTILS_ANNONCES;
}

async function demarrer(options: OptionsServeur = {}): Promise<FauxServeur> {
  const serveur: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const morceaux: Buffer[] = [];
    req.on("data", (morceau: Buffer) => morceaux.push(morceau));
    req.on("end", () => {
      if (options.muet === true) return;
      const json = JSON.parse(Buffer.concat(morceaux).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      const methode = String(json.method ?? "");
      if (methode === "initialize") {
        if (options.statutInitialize !== undefined && options.statutInitialize !== 200) {
          // ⚠️ Le serveur REPRODUIT le jeton reçu : s'il ressort côté Yuki, la
          // fuite est prouvée.
          return repondreJson(
            res,
            {
              jsonrpc: "2.0",
              id: json.id ?? null,
              error: {
                code: -32000,
                message: `refus du jeton ${String(req.headers.authorization ?? "")}`,
              },
            },
            options.statutInitialize,
          );
        }
        return repondreJson(res, {
          jsonrpc: "2.0",
          id: json.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "faux-serveur-mcp", version: "1.0.0" },
          },
        });
      }
      if (methode === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (methode === "tools/list") {
        return repondreJson(res, {
          jsonrpc: "2.0",
          id: json.id,
          result: { tools: options.outils ?? OUTILS_ANNONCES },
        });
      }
      return repondreJson(res, {
        jsonrpc: "2.0",
        id: json.id ?? null,
        error: { code: -32601, message: `méthode inconnue: ${methode}` },
      });
    });
  });
  await new Promise<void>((resoudre) => serveur.listen(0, "127.0.0.1", resoudre));
  const port = (serveur.address() as AddressInfo).port;
  const faux: FauxServeur = {
    url: `http://127.0.0.1:${port}/mcp`,
    fermer: async () => {
      serveur.closeAllConnections();
      await new Promise<void>((resoudre) => serveur.close(() => resoudre()));
    },
  };
  serveurs.push(faux);
  return faux;
}

/** URL d'un port FERMÉ (serveur arrêté) : injoignable, sans attendre de délai. */
async function urlInjoignable(): Promise<string> {
  const serveur = await demarrer();
  await serveur.fermer();
  serveurs.splice(serveurs.indexOf(serveur), 1);
  return serveur.url;
}

// ─── Banc : une instance de configuration + un registre d'un bot ───────────

interface Banc {
  deps: Parameters<typeof handleConfigRequest>[0]["deps"];
  runtime: ReturnType<typeof createConfigRuntime>;
}

function bot(id: string): BotRecord {
  return {
    id,
    nom: id,
    // Bot du registre : capacité `mcp` ouverte (elle ne conditionne PAS le test).
    capacites: [...CAPACITES_BOT],
    actif: true,
    ordre: 0,
    creeLe: "2026-01-01T00:00:00.000Z",
    plateformes: {},
  };
}

function banc(options: {
  serveurs?: Array<{ nom: string; url: string }>;
  etatMcp?: Parameters<typeof handleConfigRequest>[0]["deps"]["etatMcp"];
  testerMcp?: Parameters<typeof handleConfigRequest>[0]["deps"]["testerMcp"];
} = {}): Banc {
  const racine = mkdtempSync(join(tmpdir(), "yuki-mcp-test-route-"));
  racines.push(racine);
  const stateDir = join(racine, "state");
  mkdirSync(join(stateDir, "bots"), { recursive: true });
  const env = loadEnv({
    YUKI_LOG_LEVEL: "error",
    YUKI_MOUNT_STATE: stateDir,
    YUKI_CONFIG_STORE_PATH: join(stateDir, "config.json"),
  });
  const runtime = createConfigRuntime({
    env,
    store: new ConfigStore(env.configStorePath),
    processEnv: {},
    promptDefaults: { light: "P", heavy: "H" },
  });
  const logger = createLogger({ level: "error", sink: () => {}, secretValues: [] });
  const registre: RegistreBots = { schemaVersion: 1, bots: [bot(BOT)], echanges: {} };
  const deps = {
    runtime,
    logger,
    bots: { registre, stateDir },
    ...(options.etatMcp !== undefined ? { etatMcp: options.etatMcp } : {}),
    ...(options.testerMcp !== undefined ? { testerMcp: options.testerMcp } : {}),
  } as Parameters<typeof handleConfigRequest>[0]["deps"];
  if (options.serveurs !== undefined) {
    runtime.updatePour(
      BOT,
      { "mcp.serveurs": JSON.stringify(options.serveurs) },
      { portee: "bot", refuser: "instance" },
    );
  }
  return { deps, runtime };
}

async function appel(
  b: Banc,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ECRITURE,
): Promise<{ status: number; body: any; texte: string }> {
  const response = await handleConfigRequest({
    method,
    path,
    headers,
    body: body === undefined ? "" : JSON.stringify(body),
    deps: b.deps,
  });
  return { status: response.status, body: response.body, texte: JSON.stringify(response.body) };
}

// ─── ① ② le sondage à la demande ──────────────────────────────────────────

describe("① `testerServeurMcp` : initialize + tools/list, à la demande", () => {
  it("serveur joignable ⇒ joignable + nombre d'outils + noms EXPOSÉS", async () => {
    const serveur = await demarrer();
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "comfy-local", url: serveur.url },
      lireJeton: () => JETON,
    });
    expect(resultat.joignable).toBe(true);
    expect(resultat.ok).toBe(true);
    expect(resultat.nombre).toBe(2);
    expect(resultat.outils).toEqual([
      "mcp_comfy_local_server_info",
      "mcp_comfy_local_creer_image_test",
    ]);
    expect(resultat.erreur).toBeUndefined();
    expect(resultat.code).toBeUndefined();
    // ⚠️ Le jeton n'est jamais dans le résultat.
    expect(JSON.stringify(resultat)).not.toContain(JETON);
  });

  it("serveur injoignable ⇒ résultat typé + message LISIBLE, aucune exception", async () => {
    const mort = await urlInjoignable();
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "mort", url: mort },
      lireJeton: () => JETON,
    });
    expect(resultat.joignable).toBe(false);
    expect(resultat.ok).toBe(false);
    expect(resultat.nombre).toBe(0);
    expect(resultat.outils).toEqual([]);
    expect(resultat.code).toBe("unreachable");
    expect(resultat.erreur ?? "").toContain("INJOIGNABLE");
  });

  it("jeton absent du coffre ⇒ `not_configured` qui NOMME le secret, aucune requête", async () => {
    const serveur = await demarrer();
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "comfy-local", url: serveur.url },
      lireJeton: () => undefined,
    });
    expect(resultat.joignable).toBe(false);
    expect(resultat.code).toBe("not_configured");
    expect(resultat.erreur ?? "").toContain(nomSecretMcp(BOT, "comfy-local"));
  });

  it("serveur muet ⇒ borné par le délai (aucune attente du délai d'appel)", async () => {
    const muet = await demarrer({ muet: true });
    expect(DELAI_DECOUVERTE_MCP_MS).toBeLessThan(30_000);
    const debut = Date.now();
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "muet", url: muet.url },
      lireJeton: () => JETON,
      delaiMs: 120,
    });
    expect(Date.now() - debut).toBeLessThan(5_000);
    expect(resultat.joignable).toBe(false);
    expect(resultat.code).toBe("timeout");
    expect(resultat.erreur ?? "").toContain("n'a pas répondu");
  });

  it("401 qui RÉFLÉCHIT le jeton ⇒ le message ne le contient jamais", async () => {
    const refuse = await demarrer({ statutInitialize: 401 });
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "refuse", url: refuse.url },
      lireJeton: () => JETON,
    });
    expect(resultat.ok).toBe(false);
    expect(resultat.joignable).toBe(false);
    expect(resultat.code).toBe("unauthorized");
    expect(resultat.erreur ?? "").toContain("401");
    // ⚠️ PREUVE de masquage : le message du serveur (qui RECOPIE l'en-tête reçu)
    // est bien remonté, mais le jeton y est remplacé par la mention de masquage.
    expect(resultat.erreur ?? "").toContain("refus du jeton");
    expect(resultat.erreur ?? "").toContain("jeton masqué");
    expect(JSON.stringify(resultat)).not.toContain(JETON);
  });

  it("n'exige PAS la capacité `mcp` : le test est une VÉRIFICATION", async () => {
    const serveur = await demarrer();
    // Aucune capacité n'est fournie à `testerServeurMcp` : elle n'en dépend pas.
    const resultat = await testerServeurMcp({
      botId: BOT,
      serveur: { nom: "comfy-local", url: serveur.url },
      lireJeton: () => JETON,
    });
    expect(resultat.ok).toBe(true);
  });
});

// ─── ③ ④ la route de test ─────────────────────────────────────────────────

describe("③ ④ `POST /api/bots/<id>/mcp/test` : un NOM, jamais un jeton", () => {
  function bancAvecTester(serveurs: Array<{ nom: string; url: string }>, url: string) {
    return banc({
      serveurs,
      // Même câblage que `src/index.ts`, avec le jeton du coffre simulé.
      testerMcp: ({ botId, nom, url: cible }) =>
        testerServeurMcp({ botId, serveur: { nom, url: cible }, lireJeton: () => url }),
    });
  }

  it("serveur déclaré joignable ⇒ 200, joignable, nombre, outils, et AUCUN jeton", async () => {
    const serveur = await demarrer();
    const b = bancAvecTester([{ nom: "comfyui", url: serveur.url }], JETON);
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "comfyui" });
    expect(reponse.status).toBe(200);
    expect(reponse.body).toMatchObject({
      bot: { id: BOT },
      serveur: { nom: "comfyui", url: serveur.url },
      joignable: true,
      ok: true,
      nombre: 2,
    });
    expect(reponse.body.outils).toEqual([
      "mcp_comfyui_server_info",
      "mcp_comfyui_creer_image_test",
    ]);
    expect(typeof reponse.body.dureeMs).toBe("number");
    // ⚠️ Le jeton ne sort JAMAIS de la route (le serveur l'a pourtant réfléchi
    // dans son corps de réponse).
    expect(reponse.texte).not.toContain(JETON);
    expect(reponse.texte).not.toContain("jeton-mcp");
  });

  it("serveur déclaré INJOIGNABLE ⇒ 200 avec `ok: false` et un message lisible", async () => {
    const mort = await urlInjoignable();
    const b = bancAvecTester([{ nom: "comfyui", url: mort }], JETON);
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "comfyui" });
    expect(reponse.status).toBe(200);
    expect(reponse.body).toMatchObject({ joignable: false, ok: false, nombre: 0, code: "unreachable" });
    expect(reponse.body.outils).toEqual([]);
    expect(reponse.body.erreur ?? "").toContain("INJOIGNABLE");
    expect(reponse.texte).not.toContain(JETON);
  });

  it("401 qui réfléchit le jeton ⇒ la réponse HTTP ne le contient pas", async () => {
    const refuse = await demarrer({ statutInitialize: 401 });
    const b = bancAvecTester([{ nom: "comfyui", url: refuse.url }], JETON);
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "comfyui" });
    expect(reponse.status).toBe(200);
    expect(reponse.body.code).toBe("unauthorized");
    // ⚠️ Le message du serveur remonte, le jeton qu'il a recopié est MASQUÉ.
    expect(reponse.body.erreur ?? "").toContain("refus du jeton");
    expect(reponse.body.erreur ?? "").toContain("jeton masqué");
    expect(reponse.texte).not.toContain(JETON);
  });

  it("serveur non déclaré ⇒ 404 `serveur_mcp_inconnu` (aucune requête réseau)", async () => {
    const b = banc({
      serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }],
      testerMcp: () => {
        throw new Error("le test ne doit pas être appelé");
      },
    });
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "inconnu" });
    expect(reponse.status).toBe(404);
    expect(reponse.body.code).toBe("serveur_mcp_inconnu");
    expect(reponse.body.message).toContain("inconnu");
  });

  it("corps sans `nom` ⇒ 400 (jamais un test d'un serveur au hasard)", async () => {
    const b = banc({
      serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }],
      testerMcp: () => {
        throw new Error("le test ne doit pas être appelé");
      },
    });
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, {});
    expect(reponse.status).toBe(400);
    expect(reponse.body.code).toBe("invalid_body");
  });

  it("sans `X-Yuki-Config: 1` ⇒ refus d'écriture (la route ÉMET une requête réseau)", async () => {
    const b = banc({ serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }] });
    const reponse = await appel(
      b,
      "POST",
      `/api/bots/${BOT}/mcp/test`,
      { nom: "comfyui" },
      { "content-type": "application/json" },
    );
    expect(reponse.status).toBe(403);
  });

  it("instance sans client MCP ⇒ 503 `mcp_test_indisponible`", async () => {
    const b = banc({ serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }] });
    const reponse = await appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "comfyui" });
    expect(reponse.status).toBe(503);
    expect(reponse.body.code).toBe("mcp_test_indisponible");
  });

  it("un `GET` sur la route de test ⇒ 405 (elle émet une requête vers le serveur)", async () => {
    const b = banc({ serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }] });
    const reponse = await appel(b, "GET", `/api/bots/${BOT}/mcp/test`);
    expect(reponse.status).toBe(405);
  });

  it("bot inconnu ⇒ 404 nommant l'identifiant", async () => {
    const b = banc({ serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }] });
    const reponse = await appel(b, "POST", "/api/bots/inexistant/mcp/test", { nom: "comfyui" });
    expect(reponse.status).toBe(404);
    expect(reponse.body.code).toBe("bot_not_found");
  });

  it("un test qui ne rend JAMAIS la main ⇒ la route ne pend pas (borne dérivée du délai de découverte)", async () => {
    const b = banc({
      serveurs: [{ nom: "comfyui", url: "http://127.0.0.1:1/mcp" }],
      // ⚠️ Port qui ne rend jamais la main : c'est le FILET de la route qui parle.
      testerMcp: () => new Promise(() => undefined),
    });
    vi.useFakeTimers();
    try {
      const promesse = appel(b, "POST", `/api/bots/${BOT}/mcp/test`, { nom: "comfyui" });
      await vi.advanceTimersByTimeAsync(DELAI_DECOUVERTE_MCP_MS + 5_000 + 1_000);
      const reponse = await promesse;
      expect(reponse.status).toBe(200);
      expect(reponse.body.code).toBe("timeout");
      expect(reponse.body.erreur ?? "").toContain("n'a pas répondu");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── ⑤ `GET /api/bots/<id>/mcp` ne renvoie jamais le jeton ─────────────────

describe("⑤ `GET /api/bots/<id>/mcp` ne renvoie JAMAIS le jeton", () => {
  it("état d'échec produit par une découverte RÉELLE (serveur qui réfléchit le jeton)", async () => {
    const refuse = await demarrer({ statutInitialize: 401 });
    // Découverte réelle : le serveur répond 401 en recopiant l'en-tête Authorization.
    const { decouvrirOutilsMcp } = await import("../../src/mcp/index.js");
    const service = await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [{ nom: "comfyui", url: refuse.url }],
      lireJeton: () => JETON,
    });
    const b = banc({ etatMcp: () => service.etat });
    const reponse = await appel(b, "GET", `/api/bots/${BOT}/mcp`);
    expect(reponse.status).toBe(200);
    expect(reponse.body.serveurs).toHaveLength(1);
    expect(reponse.body.serveurs[0]).toMatchObject({ nom: "comfyui", ok: false, code: "unauthorized" });
    expect(reponse.body.serveurs[0].outils).toEqual([]);
    // ⚠️ Le message de l'échec porte bien celui du serveur, jeton MASQUÉ.
    expect(reponse.body.serveurs[0].erreur ?? "").toContain("jeton masqué");
    // ⚠️ Le jeton est masqué partout dans la réponse.
    expect(reponse.texte).not.toContain(JETON);
    expect(reponse.texte).not.toContain("jeton-mcp");
  });

  it("état indisponible ⇒ 409 `mcp_etat_indisponible` (jamais un état vide inventé)", async () => {
    const b = banc();
    const reponse = await appel(b, "GET", `/api/bots/${BOT}/mcp`);
    expect(reponse.status).toBe(409);
    expect(reponse.body.code).toBe("mcp_etat_indisponible");
  });
});
