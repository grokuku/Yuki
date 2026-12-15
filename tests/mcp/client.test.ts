/**
 * Client MCP Streamable HTTP — éprouvé contre un FAUX SERVEUR MCP LOCAL (vrai
 * `node:http`, aucun réseau externe, aucun serveur ComfyUI).
 *
 * Ce que ce fichier PROUVE, par observation des requêtes RÉELLEMENT POSTÉES :
 *  - un SEUL type de requête : `POST`, `Content-Type: application/json`,
 *    `Accept: application/json`, `Authorization: Bearer <jeton>` — jamais de
 *    `GET`, jamais de SSE ;
 *  - le handshake : `initialize` (sans en-tête de version) puis
 *    `notifications/initialized` (notification SANS `id`, réponse `202` VIDE
 *    acceptée comme un succès) ;
 *  - l'en-tête `MCP-Protocol-Version` porte la version RENVOYÉE par le serveur
 *    (écho de la version demandée), et rien d'autre ;
 *  - chaque échec donne une erreur TYPÉE distincte et un message français
 *    (401, 403, 503, 400, 413, -32601, -32602, -32603, délai, non-JSON, corps
 *    trop gros, corps de requête trop gros, serveur injoignable) ;
 *  - `tools/call` avec `isError: true` rend un RÉSULTAT (aucune exception) ;
 *  - le JETON n'apparaît dans AUCUN message d'erreur, même quand le serveur le
 *    recopie dans sa propre erreur ;
 *  - le nom exposé au modèle est `mcp_<serveur>_<outil>`, slug `[a-z0-9_]`.
 *
 * ⚠️ `main()` de `src/index.ts` n'est JAMAIS exécuté ici : ces tests ne montent
 * ni serveur Yuki, ni host Pi, ni base — rien que le module de transport.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { PREFIXE_OUTIL_MCP } from "../../src/llm/tool-policy.js";
import {
  DELAI_MCP_DEFAUT_MS,
  McpError,
  PREFIXE_NOM_OUTIL_MCP,
  creerClientMcp,
  isMcpError,
  masquerJeton,
  nomOutilMcp,
  slugOutilMcp,
  type ClientMcp,
} from "../../src/mcp/index.js";

/** Jeton de test : sa présence dans un message d'erreur fait ÉCHOUER le test. */
const JETON = "jeton-mcp-tres-secret-0123456789abcdef";

interface Recu {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
  /** Corps décodé (undefined si ce n'était pas du JSON). */
  json: Record<string, unknown> | undefined;
}

interface FauxServeur {
  url: string;
  recues: Recu[];
  fermer: () => Promise<void>;
}

/** Message JSON-RPC reçu, tel que le serveur le voit. */
interface MessageRecu extends Record<string, unknown> {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

const serveurs: FauxServeur[] = [];

afterEach(async () => {
  for (const serveur of serveurs.splice(0)) await serveur.fermer();
});

/** Démarre un faux serveur MCP (une seule route : `POST /mcp`). */
async function demarrer(
  traiter: (recu: Recu, res: ServerResponse) => void,
): Promise<FauxServeur> {
  const recues: Recu[] = [];
  const serveur: Server = createServer((req, res) => {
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
      const recu: Recu = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        json,
      };
      recues.push(recu);
      traiter(recu, res);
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

/** Réponse JSON d'un serveur MCP. */
function repondreJson(res: ServerResponse, corps: unknown, statut = 200): void {
  res.writeHead(statut, { "content-type": "application/json" });
  res.end(JSON.stringify(corps));
}

/** Résultat `initialize` conforme au serveur ComfyUI-AI-Helper réel. */
function resultatInitialisation(version: string): Record<string, unknown> {
  return {
    protocolVersion: version,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "comfyui-ai-helper", title: "ComfyUI-AI-Helper MCP", version: "1.0.0" },
    instructions: "Passerelle MCP du pack ComfyUI-AI-Helper.",
  };
}

/** Surcharges par méthode : le reste suit le comportement du vrai serveur. */
interface Surcharges {
  /** Ce que le serveur renvoie pour `initialize` (défaut : écho conforme). */
  initialize?: (message: MessageRecu, res: ServerResponse) => void;
  /** Ce que le serveur renvoie pour `notifications/initialized`. */
  notification?: (message: MessageRecu, res: ServerResponse) => void;
  /** Ce que le serveur renvoie pour `tools/list`. */
  liste?: (message: MessageRecu, res: ServerResponse) => void;
  /** Ce que le serveur renvoie pour `tools/call`. */
  appel?: (message: MessageRecu, res: ServerResponse) => void;
  /** Ce que le serveur renvoie pour `ping`. */
  ping?: (message: MessageRecu, res: ServerResponse) => void;
}

/** Faux serveur MCP conforme (écho du handshake, 202 vide, `{}` pour `ping`). */
async function demarrerServeur(surcharges: Surcharges = {}): Promise<FauxServeur> {
  return demarrer((recu, res) => {
    const message = (recu.json ?? {}) as MessageRecu;
    const methode = String(message.method ?? "");
    if (methode === "initialize") {
      if (surcharges.initialize) return surcharges.initialize(message, res);
      const demandee =
        typeof message.params?.protocolVersion === "string"
          ? message.params.protocolVersion
          : "2025-06-18";
      const version = demandee === "2025-03-26" ? "2025-03-26" : "2025-06-18";
      return repondreJson(res, {
        jsonrpc: "2.0",
        id: message.id,
        result: resultatInitialisation(version),
      });
    }
    if (methode === "notifications/initialized") {
      if (surcharges.notification) return surcharges.notification(message, res);
      // ⚠️ Le vrai serveur répond 202 SANS CORPS à une notification.
      res.writeHead(202);
      res.end();
      return;
    }
    if (methode === "ping") {
      if (surcharges.ping) return surcharges.ping(message, res);
      return repondreJson(res, { jsonrpc: "2.0", id: message.id, result: {} });
    }
    if (methode === "tools/list") {
      if (surcharges.liste) return surcharges.liste(message, res);
      return repondreJson(res, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            {
              name: "server_info",
              description: "Identité et état de la passerelle MCP.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
          ],
        },
      });
    }
    if (methode === "tools/call") {
      if (surcharges.appel) return surcharges.appel(message, res);
      return repondreJson(res, {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "{\"ok\":true}" }], isError: false },
      });
    }
    return repondreJson(res, {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: { code: -32601, message: `méthode inconnue: ${methode}` },
    });
  });
}

/** Paramètres JSON-RPC d'une requête enregistrée (typés pour les assertions). */
function paramsDe(recu: Partial<Recu>): Record<string, unknown> | undefined {
  const params = recu.json?.params;
  return params !== null && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : undefined;
}

/** Capture l'erreur (échec du test si rien n'est levé) et vérifie son type. */
async function erreurDe(promesse: Promise<unknown>): Promise<McpError> {
  try {
    await promesse;
  } catch (error) {
    expect(isMcpError(error)).toBe(true);
    return error as McpError;
  }
  throw new Error("Le test attendait une McpError : aucun échec n'a eu lieu.");
}

/** Client déjà initialisé contre un serveur conforme. */
async function clientPret(
  options: { jeton?: string; timeoutMs?: number; maxRequeteOctets?: number } = {},
): Promise<{ client: ClientMcp; serveur: FauxServeur }> {
  const serveur = await demarrerServeur();
  const client = creerClientMcp({
    url: serveur.url,
    jeton: options.jeton ?? JETON,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRequeteOctets !== undefined
      ? { maxRequeteOctets: options.maxRequeteOctets }
      : {}),
  });
  await client.initialize();
  return { client, serveur };
}

describe("handshake initialize", () => {
  it("poste initialize puis notifications/initialized (202 vide accepté comme un succès)", async () => {
    const serveur = await demarrerServeur();
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const init = await client.initialize();

    expect(serveur.recues).toHaveLength(2);
    // ⚠️ Jamais de GET, jamais de flux SSE : uniquement des POST.
    expect(serveur.recues.map((r) => r.method)).toEqual(["POST", "POST"]);
    expect(serveur.recues[0]?.url).toBe("/mcp");

    const premier = serveur.recues[0]!;
    expect(premier.headers["content-type"]).toBe("application/json");
    expect(premier.headers.accept).toBe("application/json");
    expect(premier.headers.authorization).toBe(`Bearer ${JETON}`);
    // ⚠️ Aucune version négociée AVANT l'initialize : pas d'en-tête ici.
    expect(premier.headers["mcp-protocol-version"]).toBeUndefined();
    expect(premier.json).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "yuki", version: expect.any(String) },
      },
    });

    const second = serveur.recues[1]!;
    expect(second.json?.method).toBe("notifications/initialized");
    // ⚠️ Une NOTIFICATION n'a pas d'`id` : c'est ce qui la distingue.
    expect("id" in (second.json ?? {})).toBe(false);
    expect(second.json?.params).toBeUndefined();
    // …et l'en-tête de version, lui, est présent APRÈS l'initialize.
    expect(second.headers["mcp-protocol-version"]).toBe("2025-06-18");

    expect(init.protocolVersion).toBe("2025-06-18");
    expect(init.capabilities).toEqual({ tools: { listChanged: false } });
    expect(init.serverInfo).toEqual({
      name: "comfyui-ai-helper",
      title: "ComfyUI-AI-Helper MCP",
      version: "1.0.0",
    });
    expect(init.instructions).toBe("Passerelle MCP du pack ComfyUI-AI-Helper.");
    expect(client.versionProtocole).toBe("2025-06-18");
  });

  it("porte l'en-tête MCP-Protocol-Version avec la version ÉCHOYÉE par le serveur", async () => {
    const serveur = await demarrerServeur();
    const client = creerClientMcp({
      url: serveur.url,
      jeton: JETON,
      versionDemandee: "2025-03-26",
    });

    const init = await client.initialize();
    expect(init.protocolVersion).toBe("2025-03-26");
    await client.listerOutils();

    expect(paramsDe(serveur.recues[0] ?? {})?.protocolVersion).toBe("2025-03-26");
    expect(serveur.recues[1]?.headers["mcp-protocol-version"]).toBe("2025-03-26");
    expect(serveur.recues[2]?.headers["mcp-protocol-version"]).toBe("2025-03-26");
  });

  it("accepte une réponse 200 vide à la notification (aucune erreur pour un corps absent)", async () => {
    const serveur = await demarrerServeur({
      notification: (_message, res) => {
        res.writeHead(200);
        res.end();
      },
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    await expect(client.initialize()).resolves.toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("refuse un initialize sans protocolVersion (réponse_invalide typée)", async () => {
    const serveur = await demarrerServeur({
      initialize: (message, res) =>
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          result: { capabilities: {}, serverInfo: { name: "x", version: "1" } },
        }),
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("invalid_response");
    expect(isMcpError(erreur)).toBe(true);
    expect(erreur.message).toContain("protocolVersion");
  });
});

describe("tools/list et ping", () => {
  it("rend les outils découverts et n'appelle que par POST", async () => {
    const { client, serveur } = await clientPret();

    const outils = await client.listerOutils();

    expect(outils).toEqual([
      {
        name: "server_info",
        description: "Identité et état de la passerelle MCP.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ]);
    const requete = serveur.recues[2]!;
    expect(requete.method).toBe("POST");
    expect(requete.json).toEqual({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(requete.headers["mcp-protocol-version"]).toBe("2025-06-18");
  });

  it("suit nextCursor quand le serveur pagine, et dédoublonne la collecte", async () => {
    const serveur = await demarrerServeur({
      liste: (message, res) => {
        const curseur = message.params?.cursor;
        const tools =
          curseur === "page-2"
            ? [{ name: "second_outil", description: "", inputSchema: { type: "object" } }]
            : [{ name: "server_info", description: "", inputSchema: { type: "object" } }];
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          result: { tools, ...(curseur === "page-2" ? {} : { nextCursor: "page-2" }) },
        });
      },
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    await client.initialize();

    const outils = await client.listerOutils();
    expect(outils.map((outil) => outil.name)).toEqual(["server_info", "second_outil"]);
    expect(serveur.recues[3]?.json?.params).toEqual({ cursor: "page-2" });
  });

  it("`ping` fonctionne avant l'initialize et n'envoie alors pas d'en-tête de version", async () => {
    const serveur = await demarrerServeur();
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    await expect(client.ping()).resolves.toBeUndefined();

    expect(serveur.recues).toHaveLength(1);
    expect(serveur.recues[0]?.json).toEqual({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(serveur.recues[0]?.headers["mcp-protocol-version"]).toBeUndefined();
  });

  it("refuse tools/list avant initialize (not_initialized)", async () => {
    const serveur = await demarrerServeur();
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const erreur = await erreurDe(client.listerOutils());
    expect(erreur.code).toBe("not_initialized");
    expect(serveur.recues).toHaveLength(0);
  });
});

describe("tools/call", () => {
  it("poste name + arguments et rend le résultat tel quel", async () => {
    const { client, serveur } = await clientPret();

    const resultat = await client.appelerOutil("generer_image", { prompt: "un chat" });

    expect(serveur.recues[2]?.json).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "generer_image", arguments: { prompt: "un chat" } },
    });
    expect(resultat.content).toEqual([{ type: "text", text: "{\"ok\":true}" }]);
    expect(resultat.isError).toBe(false);
  });

  it("isError:true N'EST PAS une exception : le résultat est remonté tel quel", async () => {
    const serveur = await demarrerServeur({
      appel: (message, res) =>
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: "argument manquant: chemin" }],
            isError: true,
          },
        }),
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    await client.initialize();

    const resultat = await client.appelerOutil("lire_fichier", {});

    expect(resultat.isError).toBe(true);
    expect(resultat.content[0]?.text).toBe("argument manquant: chemin");
  });

  it("transmet des arguments vides quand aucun n'est fourni", async () => {
    const { client, serveur } = await clientPret();
    await client.appelerOutil("server_info");
    expect(serveur.recues[2]?.json?.params).toEqual({ name: "server_info", arguments: {} });
  });

  it("refuse un nom d'outil vide sans rien envoyer", async () => {
    const { client, serveur } = await clientPret();
    const avant = serveur.recues.length;

    const erreur = await erreurDe(client.appelerOutil("   ", {}));
    expect(erreur.code).toBe("invalid_request");
    expect(serveur.recues).toHaveLength(avant);
  });
});

describe("statuts HTTP : une erreur TYPÉE distincte par cause", () => {
  const cas: Array<[number, string, Record<string, unknown>]> = [
    [401, "unauthorized", { error: "unauthorized" }],
    [403, "forbidden", { jsonrpc: "2.0", error: { code: -32600, message: "Origin non autorisée" } }],
    [503, "server_unavailable", { error: "service unavailable" }],
    [
      400,
      "protocol_version_refused",
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "MCP-Protocol-Version non supportée" } },
    ],
    [413, "payload_too_large", { jsonrpc: "2.0", id: null, error: { code: -32600, message: "corps trop volumineux" } }],
  ];

  for (const [statut, code, corps] of cas) {
    it(`HTTP ${statut} ⇒ McpError ${code} (statut conservé, message français)`, async () => {
      const serveur = await demarrer((_recu, res) => repondreJson(res, corps, statut));
      const client = creerClientMcp({ url: serveur.url, jeton: JETON });

      const erreur = await erreurDe(client.initialize());

      expect(erreur.code).toBe(code);
      expect(erreur.status).toBe(statut);
      expect(erreur.name).toBe("McpError");
      // Le message est en français et porte le statut observé.
      expect(erreur.message).toContain(`HTTP ${statut}`);
      expect(erreur.message).toContain(serveur.url);
    });
  }

  it("les cinq codes sont bien DISTINCTS", () => {
    const codes = cas.map(([, code]) => code);
    expect(new Set(codes).size).toBe(cas.length);
  });

  it("HTTP 400 avec -32700 (JSON illisible) ⇒ invalid_request, pas version refusée", async () => {
    const serveur = await demarrer((_recu, res) =>
      repondreJson(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON invalide" } }, 400),
    );
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("invalid_request");
  });

  it("HTTP 405 (le serveur refuse GET) ⇒ http_error, et le client n'a jamais émis de GET", async () => {
    const serveur = await demarrer((recu, res) => {
      if (recu.method === "GET") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      repondreJson(res, { error: "method not allowed" }, 405);
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("http_error");
    expect(serveur.recues.every((recu) => recu.method === "POST")).toBe(true);
  });
});

describe("erreurs JSON-RPC 2.0", () => {
  const cas: Array<[number, string, string]> = [
    [-32601, "method_not_found", "méthode inconnue"],
    [-32602, "invalid_params", "outil inconnu: generer_image"],
    [-32603, "internal_error", "échec de l'outil: server_info"],
    [-32000, "rpc_error", "erreur propriétaire du serveur"],
  ];

  for (const [codeRpc, code, messageServeur] of cas) {
    it(`${codeRpc} ⇒ McpError ${code} (code JSON-RPC conservé)`, async () => {
      const serveur = await demarrerServeur({
        appel: (message, res) =>
          repondreJson(res, {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: codeRpc, message: messageServeur },
          }),
      });
      const client = creerClientMcp({ url: serveur.url, jeton: JETON });
      await client.initialize();

      const erreur = await erreurDe(client.appelerOutil("generer_image", {}));

      expect(erreur.code).toBe(code);
      expect(erreur.rpcCode).toBe(codeRpc);
      expect(erreur.message).toContain("[JSON-RPC " + String(codeRpc) + "]");
      expect(erreur.message).toContain(messageServeur);
      expect(erreur.serverMessage).toBe(messageServeur);
    });
  }

  it("une erreur JSON-RPC de tools/list remonte aussi (méthode inconnue -32601)", async () => {
    const serveur = await demarrerServeur({
      liste: (message, res) =>
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "méthode inconnue: tools/list" },
        }),
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    await client.initialize();

    const erreur = await erreurDe(client.listerOutils());
    expect(erreur.code).toBe("method_not_found");
    expect(erreur.rpcCode).toBe(-32601);
  });
});

describe("délai, réseau et corps", () => {
  it("délai dépassé ⇒ McpError timeout (AbortSignal.timeout)", async () => {
    // ⚠️ Le serveur ne répond JAMAIS : seul le délai du client peut terminer.
    const serveur = await demarrer(() => {});
    const client = creerClientMcp({ url: serveur.url, jeton: JETON, timeoutMs: 80 });

    const erreur = await erreurDe(client.initialize());

    expect(erreur.code).toBe("timeout");
    expect(erreur.message).toContain(serveur.url);
  });

  it("serveur injoignable (port fermé) ⇒ McpError unreachable avec le code système", async () => {
    // Un serveur démarré puis fermé : son port n'écoute plus.
    const ferme = await demarrer(() => {});
    const url = ferme.url;
    await ferme.fermer();

    const client = creerClientMcp({ url, jeton: JETON, timeoutMs: 2_000 });
    const erreur = await erreurDe(client.ping());

    expect(erreur.code).toBe("unreachable");
    expect(erreur.causeCode).toBe("ECONNREFUSED");
    expect(erreur.message).toContain("connexion refusée");
  });

  it("réponse non-JSON ⇒ McpError response_not_json", async () => {
    const serveur = await demarrer((_recu, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>pas du JSON</html>");
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("response_not_json");
    expect(erreur.status).toBe(200);
  });

  it("réponse JSON hors format JSON-RPC (tableau, ou ni result ni error) ⇒ invalid_response", async () => {
    const tableau = await demarrer((_recu, res) => repondreJson(res, [{ jsonrpc: "2.0" }]));
    const clientTableau = creerClientMcp({ url: tableau.url, jeton: JETON });
    expect((await erreurDe(clientTableau.initialize())).code).toBe("invalid_response");

    const vide = await demarrer((_recu, res) => repondreJson(res, { jsonrpc: "2.0", id: 1 }));
    const clientVide = creerClientMcp({ url: vide.url, jeton: JETON });
    expect((await erreurDe(clientVide.initialize())).code).toBe("invalid_response");
  });

  it("réponse 200 sans corps à une REQUÊTE ⇒ invalid_response (202 vide n'est valable que pour une notification)", async () => {
    const serveur = await demarrer((_recu, res) => {
      res.writeHead(200);
      res.end();
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("invalid_response");
  });

  it("corps de réponse au-delà du plafond ⇒ McpError response_too_large", async () => {
    const gros = "x".repeat(50_000);
    const serveur = await demarrerServeur({
      initialize: (message, res) =>
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          result: { ...resultatInitialisation("2025-06-18"), instructions: gros },
        }),
    });
    const client = creerClientMcp({
      url: serveur.url,
      jeton: JETON,
      maxReponseOctets: 1_000,
    });

    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("response_too_large");
  });

  it("corps de REQUÊTE au-delà du plafond ⇒ request_too_large, et RIEN n'est envoyé", async () => {
    const { client, serveur } = await clientPret({ maxRequeteOctets: 1_000 });
    const avant = serveur.recues.length;

    const erreur = await erreurDe(
      client.appelerOutil("ecrire_fichier", { contenu: "y".repeat(20_000) }),
    );

    expect(erreur.code).toBe("request_too_large");
    expect(serveur.recues).toHaveLength(avant);
  });

  it("des arguments non sérialisables ⇒ invalid_request sans envoi", async () => {
    const { client, serveur } = await clientPret();
    const avant = serveur.recues.length;
    const circulaire: Record<string, unknown> = {};
    circulaire.soi = circulaire;

    const erreur = await erreurDe(client.appelerOutil("ecrire_fichier", circulaire));
    expect(erreur.code).toBe("invalid_request");
    expect(serveur.recues).toHaveLength(avant);
  });
});

describe("le jeton n'apparaît dans AUCUN message d'erreur", () => {
  it("masque le jeton même quand le serveur le recopie dans son erreur", async () => {
    const serveur = await demarrerServeur({
      appel: (message, res) =>
        repondreJson(res, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: `jeton invalide ${JETON}`, data: { jeton: JETON } },
        }),
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });
    await client.initialize();

    const erreur = await erreurDe(client.appelerOutil("server_info", {}));

    expect(erreur.message).not.toContain(JETON);
    expect(erreur.serverMessage ?? "").not.toContain(JETON);
    expect(JSON.stringify(erreur.message)).not.toContain(JETON);
    expect(erreur.message).toContain("«jeton masqué»");
  });

  it("masque le jeton dans un corps d'ERREUR HTTP brut", async () => {
    const serveur = await demarrer((_recu, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`jeton refuse : ${JETON}`);
    });
    const client = creerClientMcp({ url: serveur.url, jeton: JETON });

    const erreur = await erreurDe(client.initialize());
    expect(erreur.code).toBe("unauthorized");
    expect(erreur.message).not.toContain(JETON);
    expect(erreur.serverMessage ?? "").not.toContain(JETON);
  });

  it("ne divulgue le jeton dans aucune des erreurs de la batterie de cas", async () => {
    const erreurs: McpError[] = [];

    const serveur401 = await demarrer((_recu, res) => repondreJson(res, { error: "unauthorized" }, 401));
    erreurs.push(await erreurDe(creerClientMcp({ url: serveur401.url, jeton: JETON }).initialize()));

    const serveur413 = await demarrer((_recu, res) =>
      repondreJson(res, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "corps trop volumineux" } }, 413),
    );
    erreurs.push(await erreurDe(creerClientMcp({ url: serveur413.url, jeton: JETON }).initialize()));

    const serveur503 = await demarrer((_recu, res) => repondreJson(res, { error: "service unavailable" }, 503));
    erreurs.push(await erreurDe(creerClientMcp({ url: serveur503.url, jeton: JETON }).initialize()));

    const serveurLent = await demarrer(() => {});
    erreurs.push(
      await erreurDe(creerClientMcp({ url: serveurLent.url, jeton: JETON, timeoutMs: 80 }).initialize()),
    );

    const serveurNonJson = await demarrer((_recu, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pas du JSON");
    });
    erreurs.push(await erreurDe(creerClientMcp({ url: serveurNonJson.url, jeton: JETON }).initialize()));

    expect(erreurs).toHaveLength(5);
    for (const erreur of erreurs) {
      expect(erreur.message).not.toContain(JETON);
      expect(erreur.serverMessage ?? "").not.toContain(JETON);
      expect(String(erreur.stack ?? "")).not.toContain(JETON);
    }
  });

  it("masquerJeton remplace toutes les occurrences et supporte un jeton vide", () => {
    expect(masquerJeton(`a ${JETON} b ${JETON}`, JETON)).toBe("a «jeton masqué» b «jeton masqué»");
    expect(masquerJeton("texte", "")).toBe("texte");
    expect(masquerJeton("texte", "   ")).toBe("texte");
  });
});

describe("configuration du client", () => {
  it("refuse une URL absente, illisible ou non http(s) — sans appel réseau", () => {
    expect(() => creerClientMcp({ url: "", jeton: JETON })).toThrowError(McpError);
    for (const url of ["pas une url", "ftp://exemple/mcp", "file:///tmp/mcp"]) {
      try {
        creerClientMcp({ url, jeton: JETON });
        throw new Error("le test attendait un refus");
      } catch (error) {
        expect(isMcpError(error)).toBe(true);
        expect((error as McpError).code).toBe("invalid_url");
      }
    }
  });

  it("refuse un jeton vide (not_configured) et donne un message français", () => {
    try {
      creerClientMcp({ url: "http://127.0.0.1:1/mcp", jeton: "   " });
      throw new Error("le test attendait un refus");
    } catch (error) {
      expect(isMcpError(error)).toBe(true);
      const mcp = error as McpError;
      expect(mcp.code).toBe("not_configured");
      expect(mcp.message).toContain("YUKI_MCP_");
    }
  });

  it("normalise l'URL (chemin conservé, barre finale et requête retirées)", async () => {
    const serveur = await demarrerServeur();
    const client = creerClientMcp({
      url: `${serveur.url}/?trace=1#fragment`,
      jeton: JETON,
    });
    expect(client.url).toBe(serveur.url);
    await client.initialize();
    expect(serveur.recues[0]?.url).toBe("/mcp");
  });

  it("expose un délai par défaut raisonnable et un fetch injectable", async () => {
    expect(DELAI_MCP_DEFAUT_MS).toBe(30_000);

    let appels = 0;
    const client = creerClientMcp({
      url: "http://127.0.0.1:1/mcp",
      jeton: JETON,
      fetchImpl: (async () => {
        appels += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    await expect(client.ping()).resolves.toBeUndefined();
    expect(appels).toBe(1);
  });
});

describe("nommage des outils MCP (mcp_<serveur>_<outil>)", () => {
  it("compose mcp_<serveur>_<outil> avec un slug [a-z0-9_]", () => {
    expect(nomOutilMcp("comfy-local", "server_info")).toBe("mcp_comfy_local_server_info");
    expect(nomOutilMcp("blobby", "lire_fichier")).toBe("mcp_blobby_lire_fichier");
    // Le nom d'outil servi par le serveur est libre : on le SLUGIFIE.
    expect(nomOutilMcp("Comfy Local", "Lire-Fichier.Été")).toBe("mcp_comfy_local_lire_fichier_ete");
    expect(nomOutilMcp("  serveur__1 ", "outil--2")).toBe("mcp_serveur_1_outil_2");
    for (const nom of [
      nomOutilMcp("comfy-local", "server_info"),
      nomOutilMcp("blobby", "Lire-Fichier.Été"),
    ]) {
      expect(nom).toMatch(/^mcp_[a-z0-9_]+$/);
    }
  });

  it("le préfixe est le MÊME que celui de la politique d'outils (une seule règle)", () => {
    expect(PREFIXE_NOM_OUTIL_MCP).toBe(PREFIXE_OUTIL_MCP);
    expect(nomOutilMcp("srv", "outil").startsWith(PREFIXE_OUTIL_MCP)).toBe(true);
  });

  it("refuse un fragment vide : jamais de nom inventé", () => {
    expect(() => nomOutilMcp("", "outil")).toThrowError(/inutilisable/u);
    expect(() => nomOutilMcp("serveur", "   ")).toThrowError(/inutilisable/u);
    expect(() => slugOutilMcp("---")).toThrowError(/inutilisable/u);
  });
});
