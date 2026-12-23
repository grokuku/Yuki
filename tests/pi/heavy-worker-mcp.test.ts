/**
 * OUTILS MCP DU RÔLE LOURD (lot 5) — LE DÉFAUT QUE CE FICHIER VERROUILLE.
 *
 * ⚠️ DÉFAUT D'ORIGINE : `outilsMcp` n'était posé que dans `lightToolOptions`
 * (`src/index.ts`). Un run LOURD (tâche planifiée, étape de chaîne, déclencheur,
 * `deleguer`, worker) n'avait donc NI les outils `mcp_<serveur>_<outil>` NI
 * l'outil unique `agent_mcp_<serveur>` : il ne pouvait agir sur aucun des
 * serveurs MCP de son bot.
 *
 * Ce que ce fichier PROUVE :
 *  ① l'ALLOWLIST du rôle lourd porte les DEUX formes quand la capacité `mcp`
 *    est ouverte — et AUCUNE quand elle est fermée (fail-closed) ;
 *  ② le bloc `<outils>` du prompt lourd les annonce (phrases MCP, jamais le
 *    repli « description pas encore enregistrée ») ;
 *  ③ le worker lourd (`createSdkHeavyWorker`) porte les DÉFINITIONS (outils
 *    directs + agents dédiés) et la session simulée — qui filtre par l'allowlist
 *    comme le SDK — ne voit QUE les noms autorisés ;
 *  ④ un agent dédié du run lourd reste RESTREINT à son serveur ;
 *  ⑤ aucun DOUBLON : un nom déjà présent n'est jamais ajouté deux fois ;
 *  ⑥ gardes STATIQUES du câblage (`src/index.ts`).
 *
 * ⚠️ `main()` de `src/index.ts` n'est JAMAIS exécuté ici : la découverte
 * (`preparerMcpDesBots`), la politique (`toolAllowlist`) et la fabrique d'outils
 * (`buildHeavyActionTools`, `createSdkHeavyWorker`) sont appelées DIRECTEMENT,
 * comme le fait le câblage — et le câblage lui-même est verrouillé par source.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildModelsConfig, toolAllowlist } from "../../src/llm/index.js";
import {
  PHRASE_AGENT_MCP,
  PHRASE_OUTIL_INCONNU,
  PHRASE_OUTIL_MCP,
  blocOutils,
} from "../../src/llm/prompt-systeme.js";
import {
  nomOutilMcp,
  preparerMcpDesBots,
  type OutilMcpExpose,
  type PortOutilsMcp,
} from "../../src/mcp/index.js";
import type { PortAgentMcp } from "../../src/mcp/agent-dedie.js";
import { createLogger } from "../../src/observability/logger.js";
import { createSdkHeavyWorker } from "../../src/pi/index.js";
import { resolvePiPaths, seedSettingsFile, writeModelsFile } from "../../src/pi/config.js";
import { buildHeavyActionTools } from "../../src/pi/sdk/heavy-worker.js";
import type { EphemeralSession } from "../../src/pi/sdk/session-factory.js";

const JETON = "jeton-mcp-role-lourd-0123456789abcdef";
const BOT = "granolaf";

// ─── Faux serveur MCP (même protocole que `tests/mcp/agent-dedie.test.ts`) ───

const OUTILS_ANNONCES = [
  {
    name: "workflow_actif",
    description: "Résumé du canvas actif.",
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
  const serveur: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const morceaux: Buffer[] = [];
    req.on("data", (morceau: Buffer) => morceaux.push(morceau));
    req.on("end", () => {
      let json: Record<string, unknown> = {};
      try {
        const decode: unknown = JSON.parse(Buffer.concat(morceaux).toString("utf8"));
        if (decode !== null && typeof decode === "object" && !Array.isArray(decode)) {
          json = decode as Record<string, unknown>;
        }
      } catch {
        json = {};
      }
      const methode = String(json.method ?? "");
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
    fermer: async () => {
      serveur.closeAllConnections();
      await new Promise<void>((resoudre) => serveur.close(() => resoudre()));
    },
  };
  serveurs.push(faux);
  return faux;
}

/**
 * Prépare le bot de test : `comfy-local` en AGENT DÉDIÉ (1 outil unique) et
 * `autre` en serveur DIRECT (ses outils `mcp_autre_*`).
 */
async function preparerBot(capacites: readonly "mcp"[] = ["mcp"]) {
  const comfy = await demarrer();
  const autre = await demarrer([OUTILS_ANNONCES[1]!]);
  const preparation = await preparerMcpDesBots({
    bots: [
      {
        botId: BOT,
        capacites,
        serveurs: [
          { nom: "comfy-local", url: comfy.url, agentDedie: true },
          { nom: "autre", url: autre.url },
        ],
      },
    ],
    lireJeton: () => JETON,
  });
  return preparation.services.get(BOT);
}

/** Allowlist du rôle LOURD (même que `heavyToolOptions` : seule `outilsMcp` change). */
function allowlistLourde(
  outilsMcp: readonly string[],
  capacites: readonly "mcp"[],
): string[] {
  return toolAllowlist("heavy", {
    capacites,
    executionEnabled: true,
    imagesEnabled: true,
    librarianEnabled: true,
    outilsMcp,
  });
}

// ─── Session éphémère SIMULÉE ────────────────────────────────────────────────

interface Vu {
  /** Allowlist reçue par la session (le `tools` du SDK). */
  allowlist: string[];
  /** Définitions custom REÇUES par la session, avant filtrage du SDK. */
  definitions: string[];
  /** Noms RÉELLEMENT exposés (filtrage SDK par l'allowlist, comme en prod). */
  outils: string[];
}

type Listener = (event: unknown) => void;

function sessionSimulee(vu: Vu) {
  return async (options: {
    tools?: readonly string[];
    customTools?: readonly { name: string }[];
  }): Promise<EphemeralSession> => {
    const listeners: Listener[] = [];
    return {
      session: {
        sessionId: "session-ephemere-mcp",
        subscribe(cb: Listener): () => void {
          listeners.push(cb);
          return () => undefined;
        },
        async prompt(): Promise<void> {
          const autorises = new Set(options.tools ?? []);
          vu.allowlist = [...autorises];
          vu.definitions = (options.customTools ?? []).map((outil) => outil.name);
          // ⚠️ Le SDK ne garde que les `customTools` dont le nom est dans
          // l'allowlist (`createAgentSessionFromServices`). On rejoue ce
          // filtrage : sans lui, un bot sans capacité `mcp` paraîtrait avoir des
          // outils MCP alors qu'il n'en a AUCUN.
          vu.outils = vu.definitions.filter((nom) => autorises.has(nom));
          for (const listener of listeners) {
            listener({
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Tâche terminée." }],
              },
            });
          }
        },
        async abort(): Promise<void> {},
        dispose(): void {},
        async steer(): Promise<void> {},
      },
      diagnostics: [],
    } as unknown as EphemeralSession;
  };
}

const logger = createLogger({ level: "error", sink: () => {}, secretValues: [] });
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lancerWorker(options: {
  outilsMcp: readonly string[];
  capacites: readonly "mcp"[];
  mcp?: () => PortOutilsMcp | undefined;
  agentsMcp?: () => readonly PortAgentMcp[] | undefined;
}): Promise<Vu> {
  const root = mkdtempSync(join(tmpdir(), "yuki-heavy-mcp-"));
  tempDirs.push(root);
  const paths = resolvePiPaths({
    agentDir: join(root, "agent"),
    cwd: join(root, "workspace"),
    home: join(root, "home"),
    sessionsDir: join(root, "agent", "sessions"),
    settingsSeedPath: "config/pi/settings.json",
  });
  seedSettingsFile(paths, logger);
  writeModelsFile(paths, buildModelsConfig(), logger);
  const vu: Vu = { allowlist: [], definitions: [], outils: [] };
  const worker = createSdkHeavyWorker({
    cwd: paths.cwd,
    agentDir: paths.agentDir,
    authPath: join(paths.agentDir, "auth.json"),
    modelsPath: paths.modelsPath,
    systemPrompt: "Tu es le worker lourd de test.",
    modelReference: "llm-heavy/deepseek-v4.1-flash",
    thinking: "off",
    tools: allowlistLourde(options.outilsMcp, options.capacites),
    ...(options.mcp !== undefined ? { mcp: options.mcp } : {}),
    ...(options.agentsMcp !== undefined ? { agentsMcp: options.agentsMcp } : {}),
    createSession: sessionSimulee(vu) as never,
    idleTimeoutMs: 5_000,
    totalTimeoutMs: 10_000,
    logger,
  });
  return worker
    .run({ jobId: "job-mcp", task: "Fais le travail.", lightSessionId: "mm-bot" } as never)
    .promise.then(() => vu);
}

// ─── ① allowlist du rôle lourd ───────────────────────────────────────────────

describe("① l'allowlist du rôle LOURD porte les outils MCP de son bot", () => {
  it("capacité `mcp` ouverte : `mcp_*` ET `agent_mcp_*` sont autorisés", async () => {
    const service = await preparerBot();
    const noms = [...(service?.outils.map((outil) => outil.nom) ?? []),
      ...(service?.agentsDedies.map((agent) => agent.nom) ?? [])];
    expect(noms.sort()).toEqual(["agent_mcp_comfy_local", "mcp_autre_server_info"]);

    const allowlist = allowlistLourde(noms, ["mcp"]);
    expect(allowlist).toContain("mcp_autre_server_info");
    expect(allowlist).toContain("agent_mcp_comfy_local");
    // ⚠️ Les N outils du serveur en agent dédié ne sont JAMAIS dans l'allowlist.
    expect(allowlist).not.toContain(nomOutilMcp("comfy-local", "workflow_actif"));
  });

  it("capacité `mcp` FERMÉE : AUCUN outil MCP dans l'allowlist lourde (fail-closed)", async () => {
    const service = await preparerBot();
    const noms = [...(service?.outils.map((outil) => outil.nom) ?? []),
      ...(service?.agentsDedies.map((agent) => agent.nom) ?? [])];
    const allowlist = allowlistLourde(noms, []);
    expect(allowlist.filter((outil) => outil.startsWith("mcp_"))).toEqual([]);
    expect(allowlist.filter((outil) => outil.startsWith("agent_mcp_"))).toEqual([]);
  });

  it("le prompt lourd (bloc <outils>) ANNONCE les outils MCP, jamais le repli", async () => {
    const service = await preparerBot();
    const noms = [...(service?.outils.map((outil) => outil.nom) ?? []),
      ...(service?.agentsDedies.map((agent) => agent.nom) ?? [])];
    // ⚠️ `blocOutils` est EXACTEMENT ce que `composerPromptLourd` place dans le
    // prompt du worker lourd (`composerPromptSysteme`, role "heavy").
    const bloc = blocOutils(allowlistLourde(noms, ["mcp"]));
    expect(bloc).toContain("`mcp_autre_server_info` — " + PHRASE_OUTIL_MCP);
    expect(bloc).toContain("`agent_mcp_comfy_local` — " + PHRASE_AGENT_MCP);
    expect(bloc).not.toContain(PHRASE_OUTIL_INCONNU);
  });
});

// ─── ② ③ le worker lourd reçoit les définitions ──────────────────────────────

describe("② le worker lourd porte les outils MCP (définitions + allowlist)", () => {
  it("un bot avec capacité `mcp` voit `mcp_*` et `agent_mcp_*` dans sa session", async () => {
    const service = await preparerBot();
    const noms = [...(service?.outils.map((outil) => outil.nom) ?? []),
      ...(service?.agentsDedies.map((agent) => agent.nom) ?? [])];
    const agents: PortAgentMcp[] = (service?.agentsDedies ?? []).map((agent) => ({
      nom: agent.nom,
      serveur: agent.serveur,
      description: agent.description,
      outils: agent.outils,
      executer: async () => ({ echec: false, texte: "ok" }),
    }));
    const vu = await lancerWorker({
      outilsMcp: noms,
      capacites: ["mcp"],
      mcp: () => service,
      agentsMcp: () => agents,
    });
    expect(vu.allowlist).toContain("mcp_autre_server_info");
    expect(vu.allowlist).toContain("agent_mcp_comfy_local");
    expect(vu.outils).toContain("mcp_autre_server_info");
    expect(vu.outils).toContain("agent_mcp_comfy_local");
    // ⚠️ Les outils du serveur en agent dédié ne sont PAS des définitions du
    // worker lourd (ils vivent dans la session du sous-agent).
    expect(vu.definitions).not.toContain(nomOutilMcp("comfy-local", "workflow_actif"));
  });

  it("un bot SANS capacité `mcp` n'a AUCUN outil MCP, même ports fournis", async () => {
    const service = await preparerBot();
    const noms = [...(service?.outils.map((outil) => outil.nom) ?? []),
      ...(service?.agentsDedies.map((agent) => agent.nom) ?? [])];
    const agents: PortAgentMcp[] = (service?.agentsDedies ?? []).map((agent) => ({
      nom: agent.nom,
      serveur: agent.serveur,
      description: agent.description,
      outils: agent.outils,
      executer: async () => ({ echec: false, texte: "ok" }),
    }));
    const vu = await lancerWorker({
      outilsMcp: noms,
      capacites: [],
      mcp: () => service,
      agentsMcp: () => agents,
    });
    // ⚠️ Les définitions sont fournies, mais l'ALLOWLIST les refuse : la session
    // n'en voit aucune (c'est la capacité `mcp` qui est interruptrice).
    expect(vu.outils.filter((outil) => outil.startsWith("mcp_"))).toEqual([]);
    expect(vu.outils.filter((outil) => outil.startsWith("agent_mcp_"))).toEqual([]);
  });
});

// ─── ④ agent dédié restreint à son serveur ───────────────────────────────────

describe("④ un agent dédié du run lourd n'atteint QUE son serveur", () => {
  it("le port de l'agent du service refuse un autre nom de serveur", async () => {
    const service = await preparerBot();
    const agent = service?.agentsDedies[0];
    expect(agent?.serveur).toBe("comfy-local");
    // ⚠️ C'est CE port que `createAgentMcpExecuteur` reçoit dans le câblage
    // (`agentsMcpDuBot`, `src/index.ts`) : l'outil `agent_mcp_comfy_local` d'un
    // run lourd ne peut pas atteindre `autre`.
    await expect(agent!.port.appeler("autre", "server_info", {})).rejects.toThrow(
      /ne peut pas appeler le serveur/,
    );
  });

  it("le worker lourd n'expose l'agent QUE pour le serveur coché", async () => {
    const service = await preparerBot();
    const agents: PortAgentMcp[] = (service?.agentsDedies ?? []).map((agent) => ({
      nom: agent.nom,
      serveur: agent.serveur,
      description: agent.description,
      outils: agent.outils,
      executer: async () => ({ echec: false, texte: "ok" }),
    }));
    expect(agents.map((agent) => agent.nom)).toEqual(["agent_mcp_comfy_local"]);
    expect(agents.map((agent) => agent.serveur)).toEqual(["comfy-local"]);
  });
});

// ─── ⑤ pas de doublon ────────────────────────────────────────────────────────

describe("⑤ aucun doublon d'outil MCP dans la liste d'action du worker lourd", () => {
  it("un nom déjà présent (ou déjà pris par un autre outil MCP) est ÉCARTÉ", () => {
    const outil = (nom: string, serveur: string): OutilMcpExpose => ({
      nom,
      serveur,
      outil: nom.slice(serveur.length + 1),
      description: "d",
      inputSchema: { type: "object", properties: {} },
    });
    const port: PortOutilsMcp = {
      // ⚠️ Deux fois le MÊME nom, plus un nom déjà pris par l'agent dédié.
      outils: [
        outil("mcp_autre_server_info", "autre"),
        outil("mcp_autre_server_info", "autre"),
        outil("agent_mcp_comfy_local", "autre"),
      ],
      appeler: async () => ({ content: [], isError: false, brut: {} }),
    };
    const agents: PortAgentMcp[] = [
      {
        nom: "agent_mcp_comfy_local",
        serveur: "comfy-local",
        description: "d",
        outils: ["mcp_comfy_local_workflow_actif"],
        executer: async () => ({ echec: false, texte: "ok" }),
      },
    ];
    const tools = buildHeavyActionTools(
      { mcp: () => port, agentsMcp: () => agents },
      "session-legere",
    );
    const noms = tools.map((outil) => outil.name);
    expect(noms.filter((nom) => nom === "mcp_autre_server_info").length).toBe(1);
    expect(noms.filter((nom) => nom === "agent_mcp_comfy_local").length).toBe(1);
    // Le total des définitions MCP est bien 2 (aucune perte, aucun doublon).
    expect(noms.filter((nom) => nom.startsWith("mcp_") || nom.startsWith("agent_mcp_")).length).toBe(2);
  });
});

// ─── ⑥ gardes STATIQUES du câblage ───────────────────────────────────────────

describe("⑥ câblage (`src/index.ts`) — gardes statiques", () => {
  const index = readFileSync(join(process.cwd(), "src", "index.ts"), "utf8");
  /** Bloc SOURCE entre deux bornes (jamais une simple présence dans le fichier). */
  function bloc(source: string, debut: string, fin: string): string {
    const a = source.indexOf(debut);
    const b = source.indexOf(fin, a + debut.length);
    expect(a, `borne introuvable : ${debut}`).toBeGreaterThan(-1);
    expect(b, `borne introuvable : ${fin}`).toBeGreaterThan(a);
    return source.slice(a, b);
  }

  it("`heavyToolOptions` reçoit les outils MCP du bot (MÊME source que le léger)", () => {
    // ⚠️ Échoue sur l'origine : `heavyToolOptions` ne posait pas `outilsMcp`.
    // ⚠️ Garde CIBLÉE : `lightToolOptions` porte déjà la même ligne, donc une
    // simple présence dans le fichier ne prouverait RIEN.
    const heavy = bloc(index, "const heavyToolOptions", "const outilsDifferesDuBot");
    expect(heavy).toContain("outilsMcp: outilsMcpDuBot(botId),");
  });

  it("la fabrique du worker lourd passe `mcp` ET `agentsMcp` (par bot)", () => {
    // ⚠️ Regex ancrée : une ligne COMMENTÉE ne satisfait pas la garde.
    const worker = bloc(index, "const creerWorkerLourd", "const heavyWorker = creerWorkerLourd");
    expect(worker).toMatch(/^\s+mcp: \(\) => preparationMcp\.services\.get\(botId\),$/m);
    expect(worker).toMatch(/^\s+agentsMcp: \(\) => agentsMcpDuBot\(botId\),$/m);
  });
});
