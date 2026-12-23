/**
 * AGENT DÉDIÉ PAR SERVEUR MCP (case `mcp.serveurs[].agentDedie`).
 *
 * Ce que ce fichier PROUVE, par observation des requêtes RÉELLEMENT POSTÉES à un
 * FAUX serveur MCP local (vrai `node:http`, aucun réseau externe) :
 *  ① case COCHÉE ⇒ le bot voit EXACTEMENT 1 outil pour ce serveur
 *    (`agent_mcp_<serveur>`), dans l'ALLOWLIST **et** dans le bloc `<outils>` du
 *    prompt — jamais les N outils `mcp_<serveur>_<outil>` ;
 *  ② case DÉCOCHÉE (défaut) ⇒ les N outils, comportement du lot 3 inchangé ;
 *  ③ bot SANS la capacité `mcp` ⇒ ni l'outil unique, ni les N (aucune requête) ;
 *  ④ l'outil unique, APPELÉ, fait exécuter la demande par un sous-agent (le worker
 *    lourd, session éphémère) qui ne porte QUE les N outils du serveur, dans son
 *    propre contexte, et rend un résultat LISIBLE ;
 *  ⑤ serveur injoignable ⇒ pas d'outil unique, le démarrage aboutit ;
 *  ⑥ la DESCRIPTION de l'outil unique annonce les GROUPES d'outils annoncés par
 *    `tools/list` (pas les N noms) ;
 *  ⑦ le port du sous-agent est RESTREINT à son serveur (aucun autre serveur).
 *
 * ⚠️ `main()` de `src/index.ts` n'est JAMAIS exécuté ici : la découverte, la
 * fabrique d'outils (`createAgentMcpTools`) et l'exécuteur
 * (`createAgentMcpExecuteur`) sont appelés DIRECTEMENT, comme le fait le câblage.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildModelsConfig } from "../../src/llm/index.js";
import {
  PHRASE_AGENT_MCP,
  PHRASE_OUTIL_INCONNU,
  blocOutils,
  phraseOutil,
} from "../../src/llm/prompt-systeme.js";
import { filtrerSelonCapacites, toolAllowlistForChat } from "../../src/llm/tool-policy.js";
import {
  consigneAgentMcp,
  descriptionAgentMcp,
  groupesOutilsMcp,
  nomOutilMcp,
  preparerMcpDesBots,
  type PortAgentMcp,
} from "../../src/mcp/index.js";
import { createLogger } from "../../src/observability/logger.js";
import { createAgentMcpExecuteur } from "../../src/pi/sdk/mcp-agent-worker.js";
import { createAgentMcpTools } from "../../src/pi/sdk/mcp-agent-tools.js";
import type { EphemeralSession } from "../../src/pi/sdk/session-factory.js";
import { resolvePiPaths, seedSettingsFile, writeModelsFile } from "../../src/pi/config.js";

const JETON = "jeton-mcp-agent-dedie-0123456789abcdef";
const BOT = "granolaf";

// ─── Faux serveur MCP (même protocole que `tests/mcp/outils.test.ts`) ──────

/** 5 outils, 3 groupes : workflow (2), node (2), server (1). */
const OUTILS_ANNONCES = [
  {
    name: "workflow_actif",
    description: "Résumé du canvas actif.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "workflow_read",
    description: "JSON complet d'un workflow.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "node_add",
    description: "Ajoute un nœud au graphe.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "node_list",
    description: "Liste les types de nœuds installés.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "server_info",
    description: "Identité de la passerelle.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

interface FauxServeur {
  url: string;
  methodes: string[];
  fermer: () => Promise<void>;
}

const serveurs: FauxServeur[] = [];

afterEach(async () => {
  for (const serveur of serveurs.splice(0)) await serveur.fermer();
});

function repondreJson(res: ServerResponse, corps: unknown, statut = 200): void {
  res.writeHead(statut, { "content-type": "application/json" });
  res.end(JSON.stringify(corps));
}

async function demarrer(outils = OUTILS_ANNONCES): Promise<FauxServeur> {
  const methodes: string[] = [];
  const serveur: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const morceaux: Buffer[] = [];
    req.on("data", (morceau: Buffer) => morceaux.push(morceau));
    req.on("end", () => {
      const body = Buffer.concat(morceaux).toString("utf8");
      let json: Record<string, unknown> = {};
      try {
        const decode: unknown = JSON.parse(body);
        if (decode !== null && typeof decode === "object" && !Array.isArray(decode)) {
          json = decode as Record<string, unknown>;
        }
      } catch {
        json = {};
      }
      const methode = String(json.method ?? "");
      methodes.push(methode);
      if (methode === "initialize") {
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
        return repondreJson(res, { jsonrpc: "2.0", id: json.id, result: { tools: outils } });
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
    methodes,
    fermer: async () => {
      serveur.closeAllConnections();
      await new Promise<void>((resoudre) => serveur.close(() => resoudre()));
    },
  };
  serveurs.push(faux);
  return faux;
}

/** URL d'un port FERMÉ : injoignable tout de suite (aucun délai à attendre). */
async function urlInjoignable(): Promise<string> {
  const serveur = await demarrer();
  await serveur.fermer();
  serveurs.splice(serveurs.indexOf(serveur), 1);
  return serveur.url;
}

/** Allowlist FINALE du rôle léger (même appel que `src/index.ts`). */
function allowlistDuBot(outilsMcp: readonly string[], capacites: readonly "mcp"[]): string[] {
  return toolAllowlistForChat(
    "light",
    { capacites, outilsMcp },
    { chatMode: "local", remoteAgents: false, remoteTools: false },
  );
}

/** Les 5 noms EXPOSÉS du serveur `comfy-local`. */
const NOMS_SERVEUR = OUTILS_ANNONCES.map((outil) => nomOutilMcp("comfy-local", outil.name));

// ─── ① ② ③ ⑥ ⑦ découverte, case, capacité, description ─────────────────────

describe("① case COCHÉE : UN outil pour ce serveur, pas les N", () => {
  it("l'allowlist ET le bloc <outils> portent `agent_mcp_<serveur>`, jamais les N outils", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    const outils = preparation.outilsParBot.get(BOT) ?? [];
    expect([...outils]).toEqual(["agent_mcp_comfy_local"]);
    // ⚠️ Aucun des 5 outils du serveur n'est dans l'allowlist du bot.
    for (const nom of NOMS_SERVEUR) expect(outils).not.toContain(nom);

    const allowlist = allowlistDuBot(outils, ["mcp"]);
    expect(allowlist).toEqual(["agent_mcp_comfy_local"]);

    const bloc = blocOutils(allowlist);
    expect(bloc).toContain("`agent_mcp_comfy_local`");
    for (const nom of NOMS_SERVEUR) expect(bloc).not.toContain(nom);
    // ⚠️ Jamais la phrase de repli « description pas encore enregistrée ».
    expect(bloc).not.toContain(PHRASE_OUTIL_INCONNU);
    expect(bloc).toContain(PHRASE_AGENT_MCP);
    expect(phraseOutil("agent_mcp_comfy_local")).toBe(PHRASE_AGENT_MCP);

    // ⚠️ Le service ne porte AUCUN outil direct : `createMcpTools` ne peut pas
    // fabriquer les 5 définitions pour le host du bot.
    expect(preparation.services.get(BOT)?.outils).toEqual([]);
    // Le serveur a bien été contacté (découverte au démarrage), une seule fois.
    expect(serveur.methodes).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("le port du sous-agent porte les N outils du serveur, et la DESCRIPTION les groupes", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    const agents = preparation.services.get(BOT)?.agentsDedies ?? [];
    expect(agents.length).toBe(1);
    const agent = agents[0]!;
    expect(agent.nom).toBe("agent_mcp_comfy_local");
    expect(agent.serveur).toBe("comfy-local");
    // ⚠️ Les N outils sont l'allowlist du SOUS-AGENT (port restreint).
    expect([...agent.outils].sort()).toEqual([...NOMS_SERVEUR].sort());
    expect(agent.port.outils.length).toBe(5);
    // ⚠️ Description = GROUPES d'outils annoncés par `tools/list`, pas les N noms.
    expect(agent.description).toContain("workflow (2)");
    expect(agent.description).toContain("node (2)");
    expect(agent.description).toContain("server (1)");
    expect(agent.description).toContain("comfy-local");
    for (const outil of OUTILS_ANNONCES) expect(agent.description).not.toContain(outil.name);
  });

  it("⑦ le port du sous-agent REFUSE un autre nom de serveur", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    const agent = preparation.services.get(BOT)!.agentsDedies[0]!;
    await expect(agent.port.appeler("autre-serveur", "server_info", {})).rejects.toThrow(
      /ne peut pas appeler le serveur/,
    );
  });

  it("un serveur coché ET un serveur décoché : chacun sa famille d'outils", async () => {
    const premier = await demarrer();
    const second = await demarrer([OUTILS_ANNONCES[4]!]);
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [
            { nom: "comfy-local", url: premier.url, agentDedie: true },
            { nom: "autre", url: second.url },
          ],
        },
      ],
      lireJeton: () => JETON,
    });
    const outils = [...(preparation.outilsParBot.get(BOT) ?? [])].sort();
    expect(outils).toEqual(["agent_mcp_comfy_local", "mcp_autre_server_info"]);
    const agents = preparation.services.get(BOT)?.agentsDedies ?? [];
    expect(agents.map((agent) => agent.serveur)).toEqual(["comfy-local"]);
  });
});

describe("② case DÉCOCHÉE : les N outils, comportement inchangé", () => {
  it("sans la case (absente) les 5 outils sont exposés directement", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url }],
        },
      ],
      lireJeton: () => JETON,
    });
    const outils = preparation.outilsParBot.get(BOT) ?? [];
    expect([...outils].sort()).toEqual([...NOMS_SERVEUR].sort());
    expect(preparation.services.get(BOT)?.agentsDedies).toEqual([]);
    expect(allowlistDuBot(outils, ["mcp"]).sort()).toEqual([...NOMS_SERVEUR].sort());
  });

  it("case explicitement `false` : identique (aucun outil unique)", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: false }],
        },
      ],
      lireJeton: () => JETON,
    });
    expect([...(preparation.outilsParBot.get(BOT) ?? [])].sort()).toEqual(
      [...NOMS_SERVEUR].sort(),
    );
    expect(preparation.services.get(BOT)?.agentsDedies).toEqual([]);
  });
});

describe("③ capacité `mcp` fermée : ni l'outil unique, ni les N", () => {
  it("un bot sans la capacité n'obtient RIEN et ne contacte AUCUN serveur", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: [],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    expect(preparation.outilsParBot.get(BOT)).toBeUndefined();
    expect(preparation.services.get(BOT)).toBeUndefined();
    expect(serveur.methodes).toEqual([]);
  });

  it("même présent dans l'allowlist, `agent_mcp_*` est RETIRÉ sans la capacité", () => {
    expect(allowlistDuBot(["agent_mcp_comfy_local"], [])).toEqual([]);
    // Et le préfixe n'ouvre rien d'autre que la capacité `mcp`.
    expect(filtrerSelonCapacites(["agent_mcp_comfy_local"], ["envoi"])).toEqual([]);
    expect(filtrerSelonCapacites(["agent_mcp_comfy_local"], ["mcp"])).toEqual([
      "agent_mcp_comfy_local",
    ]);
    // Le préfixe n'est pas un joker : un nom qui ne le porte pas reste refusé.
    expect(filtrerSelonCapacites(["agent_autre", "agent_mcpfoo"], ["mcp"])).toEqual([]);
  });

  it("`agent_mcp_*` n'ouvre AUCUNE autre capacité (aucun recouvrement)", () => {
    for (const capacite of ["fichiers", "envoi", "libraire", "execution", "delegation"] as const) {
      expect(filtrerSelonCapacites(["agent_mcp_comfy_local"], [capacite]), capacite).toEqual([]);
    }
  });
});

describe("⑤ serveur injoignable : pas d'outil unique, démarrage OK", () => {
  it("case cochée + serveur injoignable ⇒ aucun outil, état en échec, aucune exception", async () => {
    const mort = await urlInjoignable();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "mort", url: mort, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    // ⚠️ Ni outil unique ni outil direct : rien n'a été découvert.
    expect(preparation.outilsParBot.get(BOT)).toBeUndefined();
    expect(preparation.services.get(BOT)).toBeUndefined();
    const etat = preparation.etatParBot.get(BOT) ?? [];
    expect(etat.length).toBe(1);
    expect(etat[0]?.ok).toBe(false);
    expect(etat[0]?.agentDedie).toBe(true);
    expect(etat[0]?.outils).toEqual([]);
  });
});

describe("⑥ description et consigne : ce que le serveur sait faire, par GROUPES", () => {
  it("`groupesOutilsMcp` classe par préfixe du nom brut, dans l'ordre d'apparition", () => {
    expect(groupesOutilsMcp(OUTILS_ANNONCES.map((outil) => ({ outil: outil.name })))).toEqual([
      { nom: "workflow", nombre: 2 },
      { nom: "node", nombre: 2 },
      { nom: "server", nombre: 1 },
    ]);
    // Un nom sans `_` est son propre groupe ; un nom vide est ignoré.
    expect(groupesOutilsMcp([{ outil: "ping" }, { outil: "" }])).toEqual([
      { nom: "ping", nombre: 1 },
    ]);
  });

  it("la description annonce les groupes, l'usage de « demande » ET de « contexte »", () => {
    const bruts = OUTILS_ANNONCES.map((outil) => ({ outil: outil.name }));
    const description = descriptionAgentMcp("comfy-local", bruts);
    expect(description).toContain("comfy-local");
    expect(description).toContain("workflow (2)");
    expect(description).toContain("5 outils");
    expect(description).toContain("« demande »");
    expect(description).toContain("« contexte »");
    expect(description).toContain("ne voit pas la conversation");
    // ⚠️ Le modèle doit savoir que cet outil est le SEUL chemin vers ce serveur
    // (aucun outil `mcp_<serveur>_<outil>` n'est dans son allowlist), et que ce
    // qu'il n'écrit pas dans « contexte » est inconnu du sous-agent.
    expect(description).toContain("SEUL moyen d'agir sur ce serveur");
    expect(description).toContain("lui est inconnu");
    for (const outil of OUTILS_ANNONCES) expect(description).not.toContain(outil.name);
  });

  it("la description SURVIT quand `tools/list` n'annonce aucun groupe (fallback)", () => {
    const description = descriptionAgentMcp("comfy-local", []);
    // Jamais vide, jamais « les 0 outils », jamais un texte sans mode d'emploi.
    expect(description.length).toBeGreaterThan(0);
    expect(description).toContain("comfy-local");
    expect(description).not.toContain("0 outils");
    expect(description).not.toContain("aucun groupe annoncé");
    expect(description).toContain("aucun groupe d'outils exploitable");
    expect(description).toContain("SEUL moyen d'agir sur ce serveur");
    expect(description).toContain("« demande »");
    expect(description).toContain("« contexte »");
  });

  it("la phrase du bloc <outils> dit qu'un agent dédié existe ET comment l'appeler", () => {
    // ⚠️ Le nom technique seul ne suffit pas : la phrase doit dire que c'est le seul
    // chemin vers ce serveur et ce qu'on met dans « demande » / « contexte ».
    expect(PHRASE_AGENT_MCP).toContain("AGENT DÉDIÉ");
    expect(PHRASE_AGENT_MCP).toContain("agent_mcp_<serveur>");
    expect(PHRASE_AGENT_MCP).toContain("SEUL moyen d'agir sur ce serveur");
    expect(PHRASE_AGENT_MCP).toContain("« demande »");
    expect(PHRASE_AGENT_MCP).toContain("« contexte »");
    expect(PHRASE_AGENT_MCP).toContain("ne voit PAS la conversation");
    const bloc = blocOutils(["agent_mcp_comfy_local"]);
    expect(bloc).toContain(`- \`agent_mcp_comfy_local\` — ${PHRASE_AGENT_MCP}`);
  });

  it("la consigne du sous-agent dit qu'il est dédié et qu'il ne voit pas la conversation", () => {
    const consigne = consigneAgentMcp(
      "comfy-local",
      OUTILS_ANNONCES.map((outil) => ({ outil: outil.name })),
    );
    expect(consigne).toContain("<agent_dedie>");
    expect(consigne).toContain("comfy-local");
    expect(consigne).toContain("groupes : workflow (2), node (2), server (1)");
    expect(consigne).toContain("ne vois pas la conversation");
    expect(consigne).toContain("LISIBLE");
  });
});

// ─── ④ l'outil unique, appelé, exécute par le sous-agent ───────────────────

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface CaptureSession {
  tools?: readonly string[];
  nomsOutils?: string[];
  prompt?: string;
  options?: Record<string, unknown>;
}

/** Session éphémère en double : elle retient ce que le worker lui a passé. */
function sessionFactice(capture: CaptureSession, reponse: string) {
  return async (options: Record<string, unknown>): Promise<EphemeralSession> => {
    capture.options = options;
    capture.tools = Array.isArray(options.tools) ? (options.tools as string[]) : [];
    const customTools = Array.isArray(options.customTools)
      ? (options.customTools as Array<{ name?: string }>)
      : [];
    capture.nomsOutils = customTools
      .map((outil) => String(outil.name ?? ""))
      .filter((nom) => nom !== "");
    type Listener = (event: unknown) => void;
    let listener: Listener | undefined;
    const session = {
      sessionId: "ephemeral-agent-mcp",
      subscribe(cb: Listener): () => void {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      async prompt(text: string): Promise<void> {
        capture.prompt = text;
        listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: reponse }],
            stopReason: "stop",
          },
        });
      },
      async abort(): Promise<void> {},
      dispose(): void {},
      async steer(): Promise<void> {},
    };
    return { session, diagnostics: [] } as unknown as EphemeralSession;
  };
}

/** Environnement Pi minimal (models.json + réglages) pour le worker lourd. */
function environnementPi(capture: CaptureSession, reponse: string) {
  const root = mkdtempSync(join(tmpdir(), "yuki-agent-mcp-"));
  tempDirs.push(root);
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  const home = join(root, "home");
  const paths = resolvePiPaths({
    agentDir,
    cwd,
    home,
    sessionsDir: join(agentDir, "sessions"),
    settingsSeedPath: "config/pi/settings.json",
  });
  const logger = createLogger({ level: "warn", secretValues: [], sink: () => undefined });
  seedSettingsFile(paths, logger);
  writeModelsFile(paths, buildModelsConfig(), logger);
  return {
    cwd: paths.cwd,
    agentDir: paths.agentDir,
    authPath: join(paths.agentDir, "auth.json"),
    modelsPath: paths.modelsPath,
    createSession: sessionFactice(capture, reponse),
    logger,
  };
}

/** Exécute un outil construit par la vraie fabrique (params JSON bruts). */
async function executer(
  outil: ReturnType<typeof createAgentMcpTools>[number],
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

describe("④ l'outil unique, appelé, fait exécuter par le sous-agent", () => {
  it("le sous-agent ne voit QUE les 5 outils du serveur, et son texte revient au bot", async () => {
    const serveur = await demarrer();
    const preparation = await preparerMcpDesBots({
      bots: [
        {
          botId: BOT,
          capacites: ["mcp"],
          serveurs: [{ nom: "comfy-local", url: serveur.url, agentDedie: true }],
        },
      ],
      lireJeton: () => JETON,
    });
    const agent = preparation.services.get(BOT)!.agentsDedies[0]!;
    const capture: CaptureSession = {};
    const env = environnementPi(capture, "Il y a 12 nœuds sur le canvas actif.");
    const portAgent: PortAgentMcp = {
      nom: agent.nom,
      serveur: agent.serveur,
      description: agent.description,
      outils: agent.outils,
      executer: createAgentMcpExecuteur({
        botId: BOT,
        serveur: agent.serveur,
        outils: agent.outils,
        port: agent.port,
        systemPrompt: `PROMPT DU SOUS-AGENT\n\n${agent.consigne}`,
        modelReference: "llm-heavy/deepseek-v4.1-flash",
        thinking: "off",
        cwd: env.cwd,
        agentDir: env.agentDir,
        authPath: env.authPath,
        modelsPath: env.modelsPath,
        idleTimeoutMs: 5_000,
        totalTimeoutMs: 10_000,
        logger: env.logger,
        createSession: env.createSession as never,
      }),
    };
    const outils = createAgentMcpTools([portAgent]);
    expect(outils.map((outil) => outil.name)).toEqual(["agent_mcp_comfy_local"]);

    const { texte, details } = await executer(outils[0]!, {
      demande: "Combien de nœuds sur le canvas actif ?",
      contexte: "L'utilisateur travaille sur le workflow « test.json ».",
    });

    // ⚠️ Le résultat du sous-agent revient TEL QUEL, lisible.
    expect(texte).toBe("Il y a 12 nœuds sur le canvas actif.");
    expect((details as { echec?: boolean }).echec).toBe(false);
    // ⚠️ La session du sous-agent ne porte QUE les 5 outils du serveur : allowlist
    // ET définitions (aucun outil d'un autre serveur, aucun outil du bot).
    expect([...(capture.tools ?? [])].sort()).toEqual([...NOMS_SERVEUR].sort());
    expect([...(capture.nomsOutils ?? [])].sort()).toEqual([...NOMS_SERVEUR].sort());
    expect(capture.nomsOutils).not.toContain("agent_mcp_comfy_local");
    // ⚠️ La demande ET le contexte (le sous-agent ne voit pas la conversation)
    // sont bien dans le premier message.
    expect(capture.prompt ?? "").toContain("Combien de nœuds sur le canvas actif ?");
    expect(capture.prompt ?? "").toContain("workflow « test.json »");
    // ⚠️ Le prompt système est celui du sous-agent (consigne d'agent dédié).
    expect(String(capture.options?.systemPrompt ?? "")).toContain("<agent_dedie>");
  });

  it("une demande vide n'ouvre AUCUNE session (et le dit)", async () => {
    const capture: CaptureSession = {};
    const executerAgent = createAgentMcpExecuteur({
      botId: BOT,
      serveur: "comfy-local",
      outils: NOMS_SERVEUR,
      port: { outils: [], appeler: async () => ({ content: [], isError: false, brut: {} }) },
      systemPrompt: "PROMPT",
      modelReference: "llm-heavy/deepseek-v4.1-flash",
      thinking: "off",
      cwd: "/tmp",
      agentDir: "/tmp",
      authPath: "/tmp/auth.json",
      modelsPath: "/tmp/models.json",
      idleTimeoutMs: 1_000,
      totalTimeoutMs: 2_000,
      logger: createLogger({ level: "warn", secretValues: [], sink: () => undefined }),
      createSession: sessionFactice(capture, "ne devrait pas être appelée") as never,
    });
    const resultat = await executerAgent("   ");
    expect(resultat.echec).toBe(true);
    expect(resultat.texte).toContain("Aucune demande");
    expect(capture.prompt).toBeUndefined();
  });

  it("un sous-agent qui ÉCHOUE rend un message LISIBLE (jamais une exception)", async () => {
    const capture: CaptureSession = {};
    const env = environnementPi(capture, "");
    const executerAgent = createAgentMcpExecuteur({
      botId: BOT,
      serveur: "comfy-local",
      outils: NOMS_SERVEUR,
      port: { outils: [], appeler: async () => ({ content: [], isError: false, brut: {} }) },
      systemPrompt: "PROMPT",
      modelReference: "llm-heavy/deepseek-v4.1-flash",
      thinking: "off",
      cwd: env.cwd,
      agentDir: env.agentDir,
      authPath: env.authPath,
      modelsPath: env.modelsPath,
      idleTimeoutMs: 1_000,
      totalTimeoutMs: 2_000,
      logger: env.logger,
      // ⚠️ La session du sous-agent ne peut pas être créée : le motif doit remonter.
      createSession: (async () => {
        throw new Error("panne de session simulée");
      }) as never,
    });
    const portAgent: PortAgentMcp = {
      nom: "agent_mcp_comfy_local",
      serveur: "comfy-local",
      description: "description",
      outils: NOMS_SERVEUR,
      executer: executerAgent,
    };
    const outils = createAgentMcpTools([portAgent]);
    const { texte, details } = await executer(outils[0]!, {
      demande: "Fais quelque chose.",
    });
    expect((details as { echec?: boolean }).echec).toBe(true);
    expect(texte).toContain("comfy-local");
    // ⚠️ Le motif est lisible : il NOMME la cause réelle, il ne dit pas « erreur ».
    expect(texte).toContain("panne de session simulée");
  });
});
