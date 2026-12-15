/**
 * OUTILS MCP DYNAMIQUES (lot 3) — découverte au démarrage, allowlist, appel,
 * bornes, message d'échec.
 *
 * Ce que ce fichier PROUVE, par observation des requêtes RÉELLEMENT POSTÉES à un
 * FAUX SERVEUR MCP local (vrai `node:http`, aucun réseau externe) :
 *  1. bot avec la capacité `mcp` + un serveur qui annonce 2 outils ⇒ 2 outils
 *     `mcp_*` dans l'ALLOWLIST **et** dans le bloc `<outils>` du prompt ;
 *  2. bot SANS la capacité `mcp` ⇒ 0 outil `mcp_*`, et AUCUNE requête au serveur
 *     (le coffre n'est même pas lu) ;
 *  3. serveur injoignable (ou jeton absent) ⇒ le démarrage aboutit, 0 outil de ce
 *     serveur, l'échec est dans l'ÉTAT et au JOURNAL, les autres serveurs servent ;
 *  4. appel d'un outil ⇒ `tools/call` sur le BON serveur, avec les arguments, et
 *     le TEXTE du `content` revient à l'agent ;
 *  5. `isError: true` ⇒ résultat remonté (aucune exception) et signalé comme échec ;
 *  6. erreur de transport (401) ⇒ message LISIBLE rendu à l'agent ;
 *  7. un outil `mcp_*` est compté LONG (la borne du tour de canal est relevée) ;
 *  8. un outil que le serveur ne liste pas (permission fermée) n'existe pas côté
 *     bot — la découverte ne fabrique rien.
 *
 * ⚠️ `main()` de `src/index.ts` n'est JAMAIS exécuté ici : aucun serveur Yuki,
 * aucun host Pi, aucune base. Les outils sont construits par la vraie fabrique
 * (`createMcpTools`) et exécutés tels quels.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  PHRASE_OUTIL_INCONNU,
  PHRASE_OUTIL_MCP,
  blocOutils,
  phraseOutil,
} from "../../src/llm/prompt-systeme.js";
import {
  channelTurnTimeoutMs,
  longRunningTool,
  toolAllowlistForChat,
} from "../../src/llm/tool-policy.js";
import {
  BORNE_OUTIL_MCP_SECONDES,
  DELAI_DECOUVERTE_MCP_MS,
  decouvrirOutilsMcp,
  nomSecretMcp,
  preparerMcpDesBots,
  type JournalMcp,
} from "../../src/mcp/index.js";
import { createMcpTools } from "../../src/pi/sdk/mcp-tools.js";

/** Jeton de test : sa présence dans un message rendu fait ÉCHOUER le test. */
const JETON = "jeton-mcp-lot3-0123456789abcdef";

const BOT = "granolaf";

interface Recu {
  url: string;
  headers: IncomingMessage["headers"];
  json: Record<string, unknown> | undefined;
}

interface FauxServeur {
  url: string;
  recues: Recu[];
  fermer: () => Promise<void>;
}

const serveurs: FauxServeur[] = [];

afterEach(async () => {
  for (const serveur of serveurs.splice(0)) await serveur.fermer();
});

/** Réponse JSON d'un serveur MCP. */
function repondreJson(res: ServerResponse, corps: unknown, statut = 200): void {
  res.writeHead(statut, { "content-type": "application/json" });
  res.end(JSON.stringify(corps));
}

/** Outils annoncés par défaut : DEUX outils, avec un schéma réel. */
const OUTILS_ANNONCES = [
  {
    name: "server_info",
    description: "Identité et état de la passerelle MCP.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "creer_image_test",
    description: "Génère une image de test (outil de démonstration).",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string", description: "Description de l'image." } },
      required: ["prompt"],
    },
  },
];

interface OptionsServeur {
  /** Outils rendus par `tools/list` (défaut : les deux ci-dessus). */
  outils?: typeof OUTILS_ANNONCES;
  /** Statut HTTP opposé à `tools/call` (défaut : 200). */
  statutAppel?: number;
  /** `isError` du résultat de `tools/call` (défaut : `false`). */
  isError?: boolean;
}

/** Démarre un faux serveur MCP conforme (handshake, 202 vide, liste, appel). */
async function demarrer(options: OptionsServeur = {}): Promise<FauxServeur> {
  const recues: Recu[] = [];
  const serveur: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const morceaux: Buffer[] = [];
    req.on("data", (morceau: Buffer) => morceaux.push(morceau));
    req.on("end", () => {
      const body = Buffer.concat(morceaux).toString("utf8");
      let json: Record<string, unknown> | undefined;
      try {
        const decode: unknown = JSON.parse(body);
        json =
          decode !== null && typeof decode === "object" && !Array.isArray(decode)
            ? (decode as Record<string, unknown>)
            : undefined;
      } catch {
        json = undefined;
      }
      recues.push({ url: req.url ?? "", headers: req.headers, json });
      const message = json ?? {};
      const methode = String(message.method ?? "");
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (methode === "initialize") {
        return repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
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
          id: message.id,
          result: { tools: options.outils ?? OUTILS_ANNONCES },
        });
      }
      if (methode === "tools/call") {
        if (options.statutAppel !== undefined && options.statutAppel !== 200) {
          return repondreJson(
            res,
            { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32000, message: "refus" } },
            options.statutAppel,
          );
        }
        return repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              { type: "text", text: `outil=${String(params.name ?? "")} recu` },
            ],
            isError: options.isError === true,
          },
        });
      }
      return repondreJson(res, {
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: { code: -32601, message: `méthode inconnue: ${methode}` },
      });
    });
  });
  await new Promise<void>((resoudre) => serveur.listen(0, "127.0.0.1", resoudre));
  const port = (serveur.address() as AddressInfo).port;
  const faux: FauxServeur = {
    url: `http://127.0.0.1:${port}/mcp`,
    recues,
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

/** Journal de test : garde les lignes pour les assertions. */
function journal(): JournalMcp & { lignes: Array<{ niveau: string; message: string; fields?: Record<string, unknown> }> } {
  const lignes: Array<{ niveau: string; message: string; fields?: Record<string, unknown> }> = [];
  return {
    lignes,
    info: (message, fields) => lignes.push({ niveau: "info", message, ...(fields ? { fields } : {}) }),
    warn: (message, fields) => lignes.push({ niveau: "warn", message, ...(fields ? { fields } : {}) }),
    debug: (message, fields) => lignes.push({ niveau: "debug", message, ...(fields ? { fields } : {}) }),
  };
}

/** Allowlist FINALE du rôle léger pour un bot (même appel que `src/index.ts`). */
function allowlistDuBot(outilsMcp: readonly string[], capacites: readonly "mcp"[]): string[] {
  return toolAllowlistForChat(
    "light",
    { capacites, outilsMcp },
    { chatMode: "local", remoteAgents: false, remoteTools: false },
  );
}

/** Exécute un outil construit par la vraie fabrique (params JSON bruts). */
async function executer(
  outil: ReturnType<typeof createMcpTools>[number],
  params: Record<string, unknown>,
): Promise<{ texte: string; details: unknown }> {
  const resultat = (await outil.execute(
    "appel-1",
    params,
    undefined,
    undefined,
    {} as never,
  )) as { content: Array<{ type: string; text?: string }>; details?: unknown };
  const texte = resultat.content
    .filter((bloc) => typeof bloc.text === "string")
    .map((bloc) => bloc.text as string)
    .join("\n");
  return { texte, details: resultat.details };
}

// ─── ① ② ⑧ découverte, capacité, allowlist et bloc <outils> ────────────────

describe("① découverte au démarrage : allowlist ET bloc <outils>", () => {
  it("2 outils annoncés ⇒ 2 outils mcp_* dans l'allowlist du bot", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url }],
        },
      ],
      lireJeton: (nom) => (nom === nomSecretMcp(BOT, "comfy-local") ? JETON : undefined),
    });

    const outils = preparation.outilsParBot.get(BOT) ?? [];
    expect([...outils].sort()).toEqual([
      "mcp_comfy_local_creer_image_test",
      "mcp_comfy_local_server_info",
    ]);
    // ⚠️ Les noms EXPOSÉS sont bien ceux de `noms.ts` (slug du serveur `comfy-local`).
    const allowlist = allowlistDuBot(outils, ["mcp"]);
    expect(allowlist.sort()).toEqual([...outils].sort());
    // Le serveur a été contacté UNE fois : `initialize` puis `tools/list`.
    const methodes = serveur.recues.map((recu) => String(recu.json?.method ?? ""));
    expect(methodes).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    // ⚠️ Aucune requête de plus : pas de découverte « à chaud ».
    serveur.recues.length = 0;
  });

  it("les 2 outils figurent dans le bloc <outils> avec une phrase LISIBLE", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        { botId: BOT, capacites: ["mcp"], serveurs: [{ nom: "comfy-local", url: serveur.url }] },
      ],
      lireJeton: () => JETON,
    });
    const allowlist = allowlistDuBot(preparation.outilsParBot.get(BOT) ?? [], ["mcp"]);
    const bloc = blocOutils(allowlist);
    expect(bloc).toContain("`mcp_comfy_local_server_info`");
    expect(bloc).toContain("`mcp_comfy_local_creer_image_test`");
    // ⚠️ Jamais la phrase de repli « description pas encore enregistrée ».
    expect(bloc).not.toContain(PHRASE_OUTIL_INCONNU);
    expect(bloc).toContain(PHRASE_OUTIL_MCP);
    expect(phraseOutil("mcp_comfy_local_server_info")).toBe(PHRASE_OUTIL_MCP);
  });

  it("un outil NON listé par le serveur (permission fermée) n'existe pas côté bot", async () => {
    // Le serveur ne liste QUE `server_info` : c'est ainsi qu'un outil sans
    // permission disparaît (le filtrage est côté serveur, dans `tools/list`).
    const serveur = await demarrer({ outils: [OUTILS_ANNONCES[0]!] });
    const preparation = await preparerMcpDesBots({
      bots: [
        { botId: BOT, capacites: ["mcp"], serveurs: [{ nom: "comfy-local", url: serveur.url }] },
      ],
      lireJeton: () => JETON,
    });
    expect(preparation.outilsParBot.get(BOT)).toEqual(["mcp_comfy_local_server_info"]);
    expect(allowlistDuBot(preparation.outilsParBot.get(BOT) ?? [], ["mcp"])).toEqual([
      "mcp_comfy_local_server_info",
    ]);
  });

  it("deux serveurs ⇒ chaque outil va sur SON serveur (découverte par serveur)", async () => {
    const premier = await demarrer();
    const second = await demarrer({ outils: [OUTILS_ANNONCES[0]!] });
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [
            { nom: "comfy-local", url: premier.url },
            { nom: "autre", url: second.url },
          ],
        },
      ],
      lireJeton: () => JETON,
    });
    expect([...(preparation.outilsParBot.get(BOT) ?? [])].sort()).toEqual([
      "mcp_autre_server_info",
      "mcp_comfy_local_creer_image_test",
      "mcp_comfy_local_server_info",
    ]);
    const etat = preparation.etatParBot.get(BOT) ?? [];
    expect(etat.map((serveur) => serveur.nom)).toEqual(["comfy-local", "autre"]);
    expect(etat.every((serveur) => serveur.ok)).toBe(true);
  });
});

describe("② capacité `mcp` fermée ⇒ ZÉRO outil, ZÉRO requête", () => {
  it("un bot sans la capacité n'obtient aucun outil, même avec un serveur déclaré", async () => {
    const serveur = await demarrer();
    const lus: string[] = [];
    const preparation = await preparerMcpDesBots({
      bots: [
        { botId: BOT, capacites: [], serveurs: [{ nom: "comfy-local", url: serveur.url }] },
      ],
      lireJeton: (nom) => {
        lus.push(nom);
        return JETON;
      },
    });
    expect(preparation.outilsParBot.get(BOT)).toBeUndefined();
    expect(preparation.services.get(BOT)).toBeUndefined();
    // ⚠️ Ni requête réseau, ni lecture du coffre : rien n'a été tenté.
    expect(serveur.recues).toEqual([]);
    expect(lus).toEqual([]);
  });

  it("même avec des noms mcp_* dans l'allowlist, la capacité fermée les RETIRE", () => {
    const allowlist = allowlistDuBot(["mcp_comfy_local_server_info"], []);
    expect(allowlist.filter((nom) => nom.startsWith("mcp_"))).toEqual([]);
  });
});

// ─── ③ échecs : le démarrage continue ─────────────────────────────────────

describe("③ serveur injoignable / jeton absent ⇒ démarrage OK, échec dit", () => {
  it("serveur injoignable : 0 outil de ce serveur, l'autre serveur sert quand même", async () => {
    const bon = await demarrer();
    const mort = await urlInjoignable();
    const log = journal();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [
            { nom: "mort", url: mort },
            { nom: "comfy-local", url: bon.url },
          ],
        },
      ],
      lireJeton: () => JETON,
      logger: log,
    });
    // Aucune exception, et les outils du serveur qui répond sont là.
    expect(preparation.outilsParBot.get(BOT)).toEqual([
      "mcp_comfy_local_server_info",
      "mcp_comfy_local_creer_image_test",
    ]);
    const etat = preparation.etatParBot.get(BOT) ?? [];
    const etatMort = etat.find((serveur) => serveur.nom === "mort");
    expect(etatMort?.ok).toBe(false);
    expect(etatMort?.outils).toEqual([]);
    expect(etatMort?.code).toBe("unreachable");
    expect(etatMort?.erreur ?? "").toContain("INJOIGNABLE");
    // ⚠️ L'échec est JOURNALISÉ (nom du serveur + cause), jamais silencieux.
    const ligne = log.lignes.find((entree) => entree.message === "mcp.decouverte.echec");
    expect(ligne?.niveau).toBe("warn");
    expect(ligne?.fields?.serveur).toBe("mort");
    expect(ligne?.fields?.code).toBe("unreachable");
  });

  it("jeton absent du coffre : le serveur n'est PAS contacté et l'échec nomme le secret", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        { botId: BOT, capacites: ["mcp"], serveurs: [{ nom: "comfy-local", url: serveur.url }] },
      ],
      lireJeton: () => undefined,
    });
    expect(preparation.outilsParBot.get(BOT)).toBeUndefined();
    expect(serveur.recues).toEqual([]);
    const etat = preparation.etatParBot.get(BOT) ?? [];
    expect(etat[0]?.ok).toBe(false);
    expect(etat[0]?.code).toBe("not_configured");
    expect(etat[0]?.erreur ?? "").toContain(nomSecretMcp(BOT, "comfy-local"));
  });

  it("le jeton n'apparaît JAMAIS dans l'état d'un échec", async () => {
    // 401 : le serveur refuse le jeton.
    const serveur = await demarrer({ statutAppel: 401 });
    const preparation = await preparerMcpDesBots({
      bots: [
        { botId: BOT, capacites: ["mcp"], serveurs: [{ nom: "refuse", url: serveur.url }] },
      ],
      lireJeton: () => JETON,
    });
    const etat = preparation.etatParBot.get(BOT) ?? [];
    // Ici la découverte réussit (liste OK) : le 401 ne porte que sur `tools/call`.
    expect(JSON.stringify(etat)).not.toContain(JETON);
  });

  it("URL invalide : échec TYPÉ, jamais une exception qui casse le démarrage", async () => {
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "bizarre", url: "pas-une-url" }],
        },
      ],
      lireJeton: () => JETON,
    });
    expect(preparation.outilsParBot.get(BOT)).toBeUndefined();
    expect(preparation.etatParBot.get(BOT)?.[0]?.code).toBe("invalid_url");
  });

  it("la découverte est bornée : un serveur muet n'attend pas le délai d'appel", async () => {
    // Serveur qui accepte la connexion et ne répond JAMAIS.
    const muet: Server = createServer(() => {
      // Volontairement : aucune réponse.
    });
    await new Promise<void>((resoudre) => muet.listen(0, "127.0.0.1", resoudre));
    const port = (muet.address() as AddressInfo).port;
    const faux: FauxServeur = {
      url: `http://127.0.0.1:${port}/mcp`,
      recues: [],
      fermer: async () => {
        muet.closeAllConnections();
        await new Promise<void>((resoudre) => muet.close(() => resoudre()));
      },
    };
    serveurs.push(faux);
    expect(DELAI_DECOUVERTE_MCP_MS).toBeLessThan(30_000);
    const debut = Date.now();
    const preparation = await preparerMcpDesBots({
      bots: [{ botId: BOT, capacites: ["mcp"], serveurs: [{ nom: "muet", url: faux.url }] }],
      lireJeton: () => JETON,
      delaiDecouverteMs: 120,
    });
    expect(Date.now() - debut).toBeLessThan(5_000);
    const etat = preparation.etatParBot.get(BOT)?.[0];
    expect(etat?.ok).toBe(false);
    expect(etat?.code).toBe("timeout");
    expect(etat?.erreur ?? "").toContain("n'a pas répondu");
  });
});

// ─── ④ ⑤ ⑥ appel d'un outil ───────────────────────────────────────────────

describe("④ appel d'un outil ⇒ tools/call sur le bon serveur, texte rendu", () => {
  async function outilsPrets(options: OptionsServeur = {}): Promise<{
    serveur: FauxServeur;
    outils: ReturnType<typeof createMcpTools>;
  }> {
    const serveur = await demarrer(options);
    const service = await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [{ nom: "comfy-local", url: serveur.url }],
      lireJeton: () => JETON,
    });
    return { serveur, outils: createMcpTools(service) };
  }

  it("l'appel part en `tools/call` avec le nom BRUT et les arguments, le texte revient", async () => {
    const { serveur, outils } = await outilsPrets();
    serveur.recues.length = 0;
    const cible = outils.find(
      (outil) => (outil as { name?: string }).name === "mcp_comfy_local_creer_image_test",
    );
    expect(cible).toBeDefined();
    const { texte, details } = await executer(cible!, { prompt: "un chat" });
    const appels = serveur.recues.filter((recu) => recu.json?.method === "tools/call");
    expect(appels.length).toBe(1);
    const params = (appels[0]!.json?.params ?? {}) as Record<string, unknown>;
    // ⚠️ Le nom envoyé au serveur est le nom BRUT, jamais le nom exposé.
    expect(params.name).toBe("creer_image_test");
    expect(params.arguments).toEqual({ prompt: "un chat" });
    expect(texte).toBe("outil=creer_image_test recu");
    expect(details).toMatchObject({ serveur: "comfy-local", outil: "creer_image_test", echec: false });
  });

  it("deux serveurs : `tools/call` part sur CELUI de l'outil appelé", async () => {
    const premier = await demarrer();
    const second = await demarrer({ outils: [OUTILS_ANNONCES[0]!] });
    const service = await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [
        { nom: "comfy-local", url: premier.url },
        { nom: "autre", url: second.url },
      ],
      lireJeton: () => JETON,
    });
    premier.recues.length = 0;
    second.recues.length = 0;
    const outils = createMcpTools(service);
    const cible = outils.find((outil) => (outil as { name?: string }).name === "mcp_autre_server_info");
    await executer(cible!, {});
    expect(second.recues.filter((recu) => recu.json?.method === "tools/call").length).toBe(1);
    expect(premier.recues).toEqual([]);
    // ⚠️ La description et le schéma viennent du SERVEUR, tels quels.
    expect((cible as { description?: string }).description).toBe(
      "Identité et état de la passerelle MCP.",
    );
    expect((cible as { parameters?: { type?: string } }).parameters?.type).toBe("object");
  });

  it("⑤ isError:true ⇒ résultat remonté (aucune exception), signalé comme échec", async () => {
    const { outils } = await outilsPrets({ isError: true });
    const cible = outils.find((outil) => (outil as { name?: string }).name === "mcp_comfy_local_server_info");
    const { texte, details } = await executer(cible!, {});
    expect(texte).toContain("Échec signalé par l'outil MCP");
    expect(texte).toContain("outil=server_info recu");
    expect(details).toMatchObject({ echec: true });
  });

  it("⑥ erreur de transport (401) ⇒ message LISIBLE, jamais d'exception", async () => {
    const { outils } = await outilsPrets({ statutAppel: 401 });
    const cible = outils.find((outil) => (outil as { name?: string }).name === "mcp_comfy_local_server_info");
    const { texte, details } = await executer(cible!, {});
    expect(texte).toContain("n'a pas abouti");
    expect(texte).toContain("HTTP 401");
    // ⚠️ Le jeton n'est jamais recopié dans le message rendu au modèle.
    expect(texte).not.toContain(JETON);
    expect(details).toMatchObject({ echec: true, code: "unauthorized" });
  });

  it("serveur disparu après la découverte ⇒ message lisible, pas de trace non gérée", async () => {
    const { serveur, outils } = await outilsPrets();
    await serveur.fermer();
    serveurs.splice(serveurs.indexOf(serveur), 1);
    const cible = outils.find((outil) => (outil as { name?: string }).name === "mcp_comfy_local_server_info");
    const { texte, details } = await executer(cible!, {});
    expect(texte).toContain("n'a pas abouti");
    expect(texte).toContain("INJOIGNABLE");
    expect(details).toMatchObject({ echec: true });
  });
});

// ─── ⑨ LOT 4 : le journal des appels MCP ─────────────────────────────────

describe("⑨ LOT 4 — un appel d'outil MCP produit un événement de journal nommé", () => {
  /** Service découvert contre un faux serveur, avec un journal capturé. */
  async function serviceLog(options: OptionsServeur = {}): Promise<{
    serveur: FauxServeur;
    outils: ReturnType<typeof createMcpTools>;
    log: ReturnType<typeof journal>;
  }> {
    const serveur = await demarrer(options);
    const log = journal();
    const service = await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [{ nom: "comfy-local", url: serveur.url }],
      lireJeton: () => JETON,
      logger: log,
    });
    return { serveur, outils: createMcpTools(service), log };
  }

  const appelsDuLog = (log: ReturnType<typeof journal>) =>
    log.lignes.filter((ligne) => ligne.message === "mcp.outil.appel");

  it("succès ⇒ événement `mcp.outil.appel` avec serveur, outil, durée et `ok: true`", async () => {
    const { outils, log, serveur } = await serviceLog();
    serveur.recues.length = 0;
    const cible = outils.find(
      (outil) => (outil as { name?: string }).name === "mcp_comfy_local_creer_image_test",
    );
    await executer(cible!, { prompt: "un chat" });
    const appels = appelsDuLog(log);
    expect(appels.length).toBe(1);
    expect(appels[0]?.niveau).toBe("info");
    expect(appels[0]?.fields).toMatchObject({
      bot: BOT,
      serveur: "comfy-local",
      outil: "creer_image_test",
      ok: true,
    });
    // ⚠️ La DURÉE est un nombre de millisecondes (jamais absente).
    expect(typeof appels[0]?.fields?.duree_ms).toBe("number");
    expect(appels[0]?.fields?.duree_ms as number).toBeGreaterThanOrEqual(0);
    // ⚠️ JAMAIS les arguments (ils peuvent porter un secret d'utilisateur), JAMAIS le jeton.
    expect(JSON.stringify(appels[0])).not.toContain("un chat");
    expect(JSON.stringify(appels[0])).not.toContain(JETON);
  });

  it("`isError: true` ⇒ même événement avec `ok: false` (jamais compté comme un succès)", async () => {
    const { outils, log } = await serviceLog({ isError: true });
    const cible = outils.find(
      (outil) => (outil as { name?: string }).name === "mcp_comfy_local_server_info",
    );
    await executer(cible!, {});
    const appels = appelsDuLog(log);
    expect(appels.length).toBe(1);
    expect(appels[0]?.niveau).toBe("warn");
    expect(appels[0]?.fields).toMatchObject({
      serveur: "comfy-local",
      outil: "server_info",
      ok: false,
      is_error: true,
    });
    expect(typeof appels[0]?.fields?.duree_ms).toBe("number");
  });

  it("erreur de transport (401) ⇒ événement `mcp.outil.appel` avec `ok: false`, code et durée", async () => {
    const { outils, log } = await serviceLog({ statutAppel: 401 });
    const cible = outils.find(
      (outil) => (outil as { name?: string }).name === "mcp_comfy_local_server_info",
    );
    await executer(cible!, {});
    const appels = appelsDuLog(log);
    expect(appels.length).toBe(1);
    expect(appels[0]?.fields).toMatchObject({
      bot: BOT,
      serveur: "comfy-local",
      outil: "server_info",
      ok: false,
      code: "unauthorized",
    });
    expect(typeof appels[0]?.fields?.duree_ms).toBe("number");
    // Le jeton n'est pas recopié dans la ligne de journal.
    expect(JSON.stringify(appels[0])).not.toContain(JETON);
  });

  it("serveur jamais découvert ⇒ l'appel rend une erreur ET une ligne de journal", async () => {
    const log = journal();
    const service = await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [],
      lireJeton: () => JETON,
      logger: log,
    });
    await expect(service.appeler("fantome", "server_info", {})).rejects.toThrow(/fantome/);
    const appels = appelsDuLog(log);
    expect(appels.length).toBe(1);
    expect(appels[0]?.fields).toMatchObject({
      serveur: "fantome",
      outil: "server_info",
      ok: false,
      code: "not_configured",
      duree_ms: 0,
    });
  });

  it("un échec de DÉCOUVERTE garde son nom stable `mcp.decouverte.echec`", async () => {
    const mort = await urlInjoignable();
    const log = journal();
    await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [{ nom: "mort", url: mort }],
      lireJeton: () => JETON,
      logger: log,
    });
    const ligne = log.lignes.find((entree) => entree.message === "mcp.decouverte.echec");
    expect(ligne?.niveau).toBe("warn");
    expect(ligne?.fields?.serveur).toBe("mort");
    expect(ligne?.fields?.code).toBe("unreachable");
    // Le jeton absent du coffre suit le même nom d'événement.
    const log2 = journal();
    await decouvrirOutilsMcp({
      botId: BOT,
      serveurs: [{ nom: "sans-jeton", url: mort }],
      lireJeton: () => undefined,
      logger: log2,
    });
    expect(
      log2.lignes.find((entree) => entree.message === "mcp.decouverte.echec")?.fields?.code,
    ).toBe("not_configured");
  });
});

// ─── ⑦ bornes ─────────────────────────────────────────────────────────────

describe("⑦ un outil mcp_* est compté LONG (la borne du tour de canal est relevée)", () => {
  it("longRunningTool reconnaît le préfixe mcp_ et déclare sa borne", () => {
    const fiche = longRunningTool("mcp_comfy_local_shell_run");
    expect(fiche).toBeDefined();
    expect(fiche?.seconds).toBe(BORNE_OUTIL_MCP_SECONDES);
    expect(fiche?.seconds).toBeGreaterThanOrEqual(120);
    // ⚠️ Les outils maison gardent leur fiche : la règle de préfixe ne les touche pas.
    expect(longRunningTool("generer_image")?.seconds).toBe(3_600);
    expect(longRunningTool("inconnu")).toBeUndefined();
  });

  it("la borne du tour de canal couvre un appel MCP de 120 s", () => {
    const CHAT_REPLY_TIMEOUT_MS = 90_000;
    expect(
      channelTurnTimeoutMs({
        tools: ["read", "mcp_comfy_local_shell_run"],
        delegationAvailable: false,
        baseMs: CHAT_REPLY_TIMEOUT_MS,
      }),
    ).toBeGreaterThanOrEqual(120_000);
    // Sans outil MCP dans l'allowlist, la borne de base reste intacte.
    expect(
      channelTurnTimeoutMs({
        tools: ["read"],
        delegationAvailable: false,
        baseMs: CHAT_REPLY_TIMEOUT_MS,
      }),
    ).toBe(CHAT_REPLY_TIMEOUT_MS);
  });
});

// ─── garde : un outil MCP ne se glisse pas dans un run de canal ───────────

describe("garde — un outil mcp_* n'est jamais offert dans un canal", () => {
  it("`toolAllowlistForChat` en mode distant retire les outils MCP", () => {
    const distant = toolAllowlistForChat(
      "light",
      { capacites: ["mcp"], outilsMcp: ["mcp_comfy_local_server_info"] },
      { chatMode: "mattermost", remoteAgents: true, remoteTools: true },
    );
    expect(distant.filter((nom) => nom.startsWith("mcp_"))).toEqual([]);
  });
});
