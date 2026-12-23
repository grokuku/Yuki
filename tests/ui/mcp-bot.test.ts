/**
 * LOTS 2 à 4 (2026-12-15) — ONGLET « MCP » D'UN BOT (`public/ui/mcp-bot.js`).
 *
 * Ce que ce fichier verrouille :
 *  ① la page porte l'onglet `tab-mcp` ET son panneau `panel-mcp` avec son
 *    conteneur `#mcp-root`, et `config.js` MONTE le panneau pour tout bot résolu ;
 *  ② le panneau rend une CASE pour la capacité `mcp` (`mcp-capacite`), qui écrit
 *    les capacités du bot par `PATCH /api/bots/<id>` (jamais un `PUT` de config) ;
 *  ③ la liste des serveurs se LIT dans `mcp.serveurs` et s'ÉCRIT par
 *    `PUT /api/bots/<id>/config` (chaîne JSON), avec un champ URL par serveur ;
 *  ④ le jeton va au COFFRE sous `YUKI_MCP_<BOT>__<SERVEUR>` — jamais dans la
 *    configuration, jamais réaffiché, et le champ est vidé après envoi ; le
 *    bouton « ✕ » efface le secret ;
 *  ⑤ LOT 4 : « Tester » appelle VRAIMENT `POST /api/bots/<id>/mcp/test` (corps
 *    `{ nom }` seulement) et affiche joignable + nombre d'outils + noms, ou un
 *    message lisible — un échec ne casse rien ;
 *  ⑤ bis l'onglet AFFICHE l'ÉTAT par serveur (`GET /api/bots/<id>/mcp`) :
 *    joignable + outils, ou la cause de l'échec ; état indisponible ⇒ dit ;
 *  ⑥ aucun `innerHTML`, aucun `.style.`, aucun `setAttribute("style")`, aucun
 *    `window.confirm(` dans les modules concernés (CSP).
 *
 * ⚠️ DOM SIMULÉ : Vitest tourne en `environment: "node"` (ni jsdom ni happy-dom).
 * ⚠️ `main()` de `config.js` n'est jamais exécuté par les tests : le montage
 * réel n'est couvert que par `tsc` + la garde statique ci-dessous.
 * ⚠️ Échoue sans le code : `public/ui/mcp-bot.js` n'existe pas.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  initMcpBotPanel,
  TEXTE_ETAT_MCP,
  TEXTE_TEST_MCP,
} from "../../public/ui/mcp-bot.js";
import { nomSecretMcp } from "../../src/mcp/jetons.js";

const lire = (nom: string): string =>
  readFileSync(join(process.cwd(), "public", "ui", nom), "utf8");

const BOTS_HTML = lire("bots.html");
const CONFIG_JS = lire("config.js");

// ─── DOM minimal ───────────────────────────────────────────────────────────

class Noeud {
  tag: string;
  children: Noeud[];
  parent: Noeud | null;
  attrs: Map<string, string>;
  textContent: string;
  className: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  valueInterne: string;
  listeners: Map<string, Array<(evenement?: unknown) => void>>;

  constructor(tag: string) {
    this.tag = tag;
    this.children = [];
    this.parent = null;
    this.attrs = new Map();
    this.textContent = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.valueInterne = "";
    this.listeners = new Map();
  }

  setAttribute(nom: string, valeur: unknown): void {
    this.attrs.set(nom, String(valeur));
  }

  getAttribute(nom: string): string | null {
    return this.attrs.get(nom) ?? null;
  }

  removeAttribute(nom: string): void {
    this.attrs.delete(nom);
  }

  append(...noeuds: Noeud[]): void {
    for (const noeud of noeuds) {
      noeud.parent = this;
      this.children.push(noeud);
    }
  }

  replaceChildren(...noeuds: Noeud[]): void {
    for (const enfant of this.children) enfant.parent = null;
    this.children = [];
    this.append(...noeuds);
  }

  addEventListener(type: string, fn: (evenement?: unknown) => void): void {
    const liste = this.listeners.get(type) ?? [];
    liste.push(fn);
    this.listeners.set(type, liste);
  }

  declencher(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  get value(): string {
    return this.valueInterne;
  }

  set value(valeur: string) {
    this.valueInterne = String(valeur);
  }

  focus(): void {
    // Volontairement vide : le focus n'existe pas dans ce DOM simulé.
  }
}

function descendants(racine: Noeud): Noeud[] {
  const sortie: Noeud[] = [];
  for (const enfant of racine.children) sortie.push(enfant, ...descendants(enfant));
  return sortie;
}

function parId(racine: Noeud, id: string): Noeud | null {
  return descendants(racine).find((noeud) => noeud.attrs.get("id") === id) ?? null;
}

function parTexte(racine: Noeud, texte: string): Noeud | null {
  return descendants(racine).find((noeud) => noeud.textContent === texte) ?? null;
}

/** Texte visible d'un sous-arbre (textContent posé + nœuds texte). */
function texte(racine: Noeud): string {
  const morceaux = [racine.textContent];
  for (const enfant of racine.children) morceaux.push(texte(enfant));
  return morceaux.filter((morceau) => morceau !== "").join(" · ");
}

const DOM_PRECEDENT = {
  document: (globalThis as Record<string, unknown>).document,
  Node: (globalThis as Record<string, unknown>).Node,
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).Node = Noeud;
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new Noeud(tag),
    createTextNode: (contenu: string) => {
      const noeud = new Noeud("#text");
      noeud.textContent = contenu;
      return noeud;
    },
    activeElement: null,
    getElementById: () => null,
  };
});

afterEach(async () => {
  // ⚠️ Les clics déclenchent des chaînes `void (async () => …)()` qui finissent
  // APRÈS le test (rafraîchissement, rendu). On les laisse se terminer AVANT de
  // rendre le `document` simulé : sinon un rendu tardif lirait un `document`
  // absent et lèverait une rejet non capturée.
  for (let essai = 0; essai < 10; essai += 1) {
    await new Promise((resoudre) => setTimeout(resoudre, 0));
  }
  (globalThis as Record<string, unknown>).document = DOM_PRECEDENT.document;
  (globalThis as Record<string, unknown>).Node = DOM_PRECEDENT.Node;
});

// ─── Serveur simulé ────────────────────────────────────────────────────────

interface Appel {
  url: string;
  method: string;
  body: unknown;
}

interface Options {
  serveurs?: Array<{ nom: string; url: string; agentDedie?: boolean }>;
  capacites?: string[];
  noms?: string[];
  /** Le PUT de configuration refuse (pour vérifier qu'aucune case ne mente). */
  refusPut?: boolean;
  /** Serveurs de l'ÉTAT servi par `GET /api/bots/<id>/mcp` (défaut : aucun). */
  etatServeurs?: Array<Record<string, unknown>>;
  /** Capacité rendue par cette même route (défaut : true). */
  etatCapacite?: boolean;
  /** Statut HTTP de `GET /api/bots/<id>/mcp` (409 = état indisponible). */
  statutEtat?: number;
  /** Réponse de `POST /api/bots/<id>/mcp/test` (défaut : joignable, 2 outils). */
  reponseTest?: Record<string, unknown>;
  /** Statut HTTP de `POST /api/bots/<id>/mcp/test` (défaut : 200). */
  statutTest?: number;
}

function serveur(options: Options = {}) {
  const appels: Appel[] = [];
  const noms = new Set(options.noms ?? []);
  const serveurs = [...(options.serveurs ?? [])];
  const capacites = [...(options.capacites ?? [])];
  const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    appels.push({ url, method, body });
    if (url === "/api/secrets" && method === "POST") {
      const nom = (body as { name?: string })?.name;
      if (typeof nom === "string") noms.add(nom);
      return { ok: true, status: 200, json: async () => ({ entry: { name: nom } }) };
    }
    if (url.startsWith("/api/secrets/") && method === "DELETE") {
      const nom = decodeURIComponent(url.slice("/api/secrets/".length));
      noms.delete(nom);
      return { ok: true, status: 200, json: async () => ({ deleted: nom }) };
    }
    if (url === "/api/secrets") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          configured: true,
          entries: [...noms].map((nom) => ({ name: nom })),
        }),
      };
    }
    if (url === "/api/bots") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          bots: [{ id: "granolaf", nom: "Granolaf", capacites: [...capacites] }],
        }),
      };
    }
    if (url === "/api/bots/granolaf" && method === "PATCH") {
      const demandees = (body as { capacites?: string[] })?.capacites ?? [];
      capacites.splice(0, capacites.length, ...demandees);
      return {
        ok: true,
        status: 200,
        json: async () => ({ bot: { id: "granolaf", capacites: [...capacites] }, rechargementRequis: false }),
      };
    }
    if (url === "/api/bots/granolaf/config" && method === "PUT") {
      if (options.refusPut === true) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: "invalid_url", message: "Adresse invalide." }),
        };
      }
      const brut = (body as Record<string, string>)["mcp.serveurs"] ?? "[]";
      serveurs.splice(0, serveurs.length, ...(JSON.parse(brut) as typeof serveurs));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/bots/granolaf/config") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            "mcp.serveurs": {
              // ⚠️ La case `agentDedie` fait partie de la valeur stockée : le
              // panneau la relit comme le reste (aucune source à part).
              value: JSON.stringify(
                serveurs.map((s) => ({
                  nom: s.nom,
                  url: s.url,
                  agentDedie: s.agentDedie === true,
                })),
              ),
              scope: "bot",
            },
          },
        }),
      };
    }
    if (url === "/api/bots/granolaf/mcp") {
      const statut = options.statutEtat ?? 200;
      if (statut !== 200) {
        return {
          ok: false,
          status: statut,
          json: async () => ({
            error: "mcp_etat_indisponible",
            code: "mcp_etat_indisponible",
            message: "État MCP indisponible : cette instance n'a pas de découverte MCP au démarrage.",
          }),
        };
      }
      const etatServeurs = options.etatServeurs ?? [];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          bot: { id: "granolaf" },
          capacite: options.etatCapacite !== false,
          serveurs: etatServeurs,
          outils: etatServeurs.flatMap((serveur) =>
            Array.isArray(serveur.outils) ? (serveur.outils as string[]) : [],
          ),
        }),
      };
    }
    if (url === "/api/bots/granolaf/mcp/test") {
      const statut = options.statutTest ?? 200;
      if (statut !== 200) {
        return {
          ok: false,
          status: statut,
          json: async () => ({
            error: "mcp_test_indisponible",
            code: "mcp_test_indisponible",
            message: "Test MCP indisponible : cette instance n'a pas de client MCP côté serveur.",
          }),
        };
      }
      const reponse = options.reponseTest ?? {
        bot: { id: "granolaf" },
        serveur: { nom: "comfyui", url: "https://comfy.exemple.fr/mcp" },
        joignable: true,
        ok: true,
        nombre: 2,
        outils: ["mcp_comfyui_server_info", "mcp_comfyui_creer_image_test"],
        dureeMs: 12,
      };
      return { ok: true, status: 200, json: async () => reponse };
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ error: "unexpected", message: `route inattendue ${url}` }),
    };
  };
  return { appels, fetchImpl, noms, serveurs, capacites };
}

/** Laisse tourner les promesses déclenchées par un clic (`void (async () => …)()`). */
async function laisserTourner(verifier: () => boolean): Promise<void> {
  for (let essai = 0; essai < 50; essai += 1) {
    if (verifier()) return;
    await new Promise((resoudre) => setTimeout(resoudre, 0));
  }
  throw new Error("la condition attendue ne s'est jamais réalisée");
}

/** Monte le panneau sur une racine neuve, avec un serveur simulé. */
function monter(options: Options = {}) {
  const root = new Noeud("div");
  const monde = serveur(options);
  const panneau = initMcpBotPanel({
    root: root as never,
    botId: "granolaf",
    botNom: "Granolaf",
    fetchImpl: monde.fetchImpl as unknown as typeof fetch,
  });
  return { root, ...monde, panneau };
}

// ─── ① le markup et le montage existent ───────────────────────────────────

describe("① onglet « MCP » : markup, panneau, montage", () => {
  it("la page d'un bot porte l'onglet `tab-mcp` ET le panneau `panel-mcp`", () => {
    expect(BOTS_HTML).toContain('id="tab-mcp"');
    expect(BOTS_HTML).toContain('aria-controls="panel-mcp"');
    expect(BOTS_HTML).toContain('id="panel-mcp"');
    expect(BOTS_HTML).toContain('aria-labelledby="tab-mcp"');
    // Le conteneur du composant autonome est DANS le panneau.
    const panneau = BOTS_HTML.slice(
      BOTS_HTML.indexOf('id="panel-mcp"'),
      BOTS_HTML.indexOf("</main>"),
    );
    expect(panneau).toContain('id="mcp-root"');
  });

  it("`config.js` monte le panneau pour tout bot résolu (jamais « actif » seulement)", () => {
    expect(CONFIG_JS).toContain("initMcpBotPanel({");
    expect(CONFIG_JS).toContain('document.getElementById("mcp-root")');
    // ⚠️ Garde de RENDU : sans `botId`, le panneau n'est pas monté (on n'affiche
    // jamais les serveurs d'un autre bot en laissant croire qu'ils sont à lui).
    expect(CONFIG_JS).toContain("botDesMcp !== \"\" && mcpRoot");
  });

  it("sans identifiant de bot, le panneau refuse de se monter", () => {
    expect(() => initMcpBotPanel({ root: new Noeud("div") as never } as never)).toThrow(
      /identifiant de bot absent/,
    );
  });
});

// ─── ② la capacité `mcp` ──────────────────────────────────────────────────

describe("② la case de la capacité `mcp` écrit les capacités du bot", () => {
  it("la case existe, reflète l'état RÉEL et coche `mcp` par PATCH", async () => {
    const { root, appels, capacites } = monter({ capacites: ["envoi"] });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots"));
    const laCase = parId(root, "mcp-capacite");
    expect(laCase).toBeInstanceOf(Noeud);
    // État RÉEL lu dans `GET /api/bots` : la capacité n'est pas cochée.
    expect(laCase?.checked).toBe(false);

    laCase!.checked = true;
    laCase!.declencher("change");
    await laisserTourner(() =>
      appels.some((appel) => appel.method === "PATCH" && appel.url === "/api/bots/granolaf"),
    );
    const patch = appels.find((appel) => appel.method === "PATCH");
    // ⚠️ La liste ENVOYÉE est complète : `mcp` s'AJOUTE, `envoi` ne disparaît pas.
    expect((patch?.body as { capacites?: string[] })?.capacites).toEqual(["envoi", "mcp"]);
    expect(capacites).toContain("mcp");
  });

  it("décocher retire `mcp` SANS toucher aux autres capacités", async () => {
    const { root, appels } = monter({ capacites: ["envoi", "mcp"] });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots"));
    const laCase = parId(root, "mcp-capacite");
    expect(laCase?.checked).toBe(true);

    laCase!.checked = false;
    laCase!.declencher("change");
    await laisserTourner(() => appels.some((appel) => appel.method === "PATCH"));
    const patch = appels.find((appel) => appel.method === "PATCH");
    expect((patch?.body as { capacites?: string[] })?.capacites).toEqual(["envoi"]);
  });

  it("la page DIT ce que la case ouvre : les outils `mcp_<serveur>_<outil>`", async () => {
    const { root, appels } = monter({ capacites: ["mcp"] });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots"));
    const visible = texte(root);
    expect(visible).toContain("mcp_<serveur>_<outil>");
    expect(visible).toContain("Capacité MCP ACTIVE");
  });
});

// ─── ③ les serveurs déclarés ──────────────────────────────────────────────

describe("③ les serveurs se lisent dans `mcp.serveurs` et s'écrivent par PUT", () => {
  it("un serveur déclaré rend son nom, son URL et un champ par serveur", async () => {
    const { root, appels } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/config"));
    await laisserTourner(() => parId(root, "mcp-url-comfyui") !== null);
    const champ = parId(root, "mcp-url-comfyui");
    expect(champ?.value).toBe("https://comfy.exemple.fr/mcp");
    expect(texte(root)).toContain("comfyui");
  });

  it("aucun serveur déclaré ⇒ la page le DIT (pas de liste muette)", async () => {
    const { root, appels } = monter();
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/config"));
    expect(texte(root)).toContain("Aucun serveur MCP déclaré pour ce bot.");
  });

  it("ajouter un serveur écrit la LISTE ENTIÈRE par `PUT /api/bots/<id>/config`", async () => {
    const { root, appels, serveurs } = monter({
      serveurs: [{ nom: "notes", url: "http://127.0.0.1:8765/mcp" }],
    });
    await laisserTourner(() => parId(root, "mcp-nouveau-nom") !== null);
    await laisserTourner(() => parId(root, "mcp-url-notes") !== null);
    const nomInput = parId(root, "mcp-nouveau-nom")!;
    const urlInput = parId(root, "mcp-nouvelle-url")!;
    nomInput.value = "comfyui";
    urlInput.value = "https://comfy.exemple.fr/mcp";
    parTexte(root, "Ajouter le serveur")!.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.method === "PUT"));
    const put = appels.find((appel) => appel.method === "PUT");
    expect(put?.url).toBe("/api/bots/granolaf/config");
    // ⚠️ La valeur est la chaîne JSON canonique du champ `liste` du schéma.
    const envoye = (put?.body as Record<string, string>)["mcp.serveurs"];
    expect(JSON.parse(envoye)).toEqual([
      { nom: "notes", url: "http://127.0.0.1:8765/mcp", agentDedie: false },
      { nom: "comfyui", url: "https://comfy.exemple.fr/mcp", agentDedie: false },
    ]);
    expect(serveurs.map((s) => s.nom)).toEqual(["notes", "comfyui"]);
  });

  it("③ bis la case « agent dédié » existe PAR SERVEUR et écrit la config DU BOT", async () => {
    const { root, appels, serveurs } = monter({
      serveurs: [
        { nom: "comfyui", url: "https://comfy.exemple.fr/mcp" },
        { nom: "notes", url: "http://127.0.0.1:8765/mcp", agentDedie: true },
      ],
    });
    await laisserTourner(() => parId(root, "mcp-agent-comfyui") !== null);
    const caseComfy = parId(root, "mcp-agent-comfyui");
    const caseNotes = parId(root, "mcp-agent-notes");
    // ⚠️ Une case PAR serveur, qui reflète la valeur RÉELLE du store.
    expect(caseComfy?.attrs.get("type")).toBe("checkbox");
    expect(caseNotes?.attrs.get("type")).toBe("checkbox");
    expect(caseComfy?.checked).toBe(false);
    expect(caseNotes?.checked).toBe(true);
    // La phrase d'aide dit ce que la case change.
    expect(texte(root)).toContain("agent_mcp_<serveur>");
    expect(texte(root)).toContain("sous-agent");

    caseComfy!.checked = true;
    caseComfy!.declencher("change");
    await laisserTourner(() => appels.some((appel) => appel.method === "PUT"));
    const put = appels.find((appel) => appel.method === "PUT");
    // ⚠️ Config DU BOT, jamais `/api/config` (dimension par serveur d'UN bot).
    expect(put?.url).toBe("/api/bots/granolaf/config");
    expect(appels.some((appel) => appel.url === "/api/config")).toBe(false);
    expect(JSON.parse((put?.body as Record<string, string>)["mcp.serveurs"])).toEqual([
      { nom: "comfyui", url: "https://comfy.exemple.fr/mcp", agentDedie: true },
      { nom: "notes", url: "http://127.0.0.1:8765/mcp", agentDedie: true },
    ]);
    expect(serveurs.find((s) => s.nom === "comfyui")?.agentDedie).toBe(true);
    // La coche n'écrase PAS l'URL ni les autres serveurs.
    expect(serveurs.find((s) => s.nom === "comfyui")?.url).toBe(
      "https://comfy.exemple.fr/mcp",
    );
  });

  it("③ bis un refus du PUT remet la case dans son état RÉEL (aucun mensonge)", async () => {
    const { root, appels } = monter({ refusPut: true, serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }] });
    await laisserTourner(() => parId(root, "mcp-agent-comfyui") !== null);
    const laCase = parId(root, "mcp-agent-comfyui")!;
    laCase.checked = true;
    laCase.declencher("change");
    await laisserTourner(() => appels.some((appel) => appel.method === "PUT"));
    // ⚠️ Le serveur a refusé : la case reprend l'état lu (décochée).
    await laisserTourner(() => parId(root, "mcp-agent-comfyui")?.checked === false);
    expect(parId(root, "mcp-agent-comfyui")?.checked).toBe(false);
  });

  it("un nom DÉJÀ déclaré est refusé AVANT l'appel (aucune requête émise)", async () => {
    const { root, appels } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => parId(root, "mcp-nouveau-nom") !== null);
    await laisserTourner(() => parId(root, "mcp-url-comfyui") !== null);
    parId(root, "mcp-nouveau-nom")!.value = "comfyui";
    parId(root, "mcp-nouvelle-url")!.value = "https://autre.exemple.fr/mcp";
    parTexte(root, "Ajouter le serveur")!.declencher("click");
    await laisserTourner(() => texte(root).includes("déjà déclaré"));
    expect(appels.filter((appel) => appel.method === "PUT")).toEqual([]);
  });

  it("une URL invalide est refusée AVANT l'appel", async () => {
    const { root, appels } = monter();
    await laisserTourner(() => parId(root, "mcp-nouveau-nom") !== null);
    parId(root, "mcp-nouveau-nom")!.value = "comfyui";
    parId(root, "mcp-nouvelle-url")!.value = "comfy.exemple.fr";
    parTexte(root, "Ajouter le serveur")!.declencher("click");
    await laisserTourner(() => texte(root).includes("URL doit être complète"));
    expect(appels.filter((appel) => appel.method === "PUT")).toEqual([]);
  });

  it("un refus du serveur au PUT laisse la liste INTACTE (aucun mensonge)", async () => {
    const { root, appels } = monter({ refusPut: true });
    await laisserTourner(() => parId(root, "mcp-nouveau-nom") !== null);
    parId(root, "mcp-nouveau-nom")!.value = "comfyui";
    parId(root, "mcp-nouvelle-url")!.value = "https://comfy.exemple.fr/mcp";
    parTexte(root, "Ajouter le serveur")!.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.method === "PUT"));
    // La liste affichée reste celle relue du serveur (vide).
    expect(parId(root, "mcp-serveur-comfyui")).toBe(null);
    expect(texte(root)).toContain("Aucun serveur MCP déclaré");
  });
});

// ─── ④ le jeton va au COFFRE ──────────────────────────────────────────────

describe("④ le jeton va au coffre, masqué, jamais dans la configuration", () => {
  it("le champ jeton est masqué (`password`) et son envoi vise `YUKI_MCP_<BOT>__<SERVEUR>`", async () => {
    const { root, appels, noms } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => parId(root, "mcp-jeton-comfyui") !== null);
    const champ = parId(root, "mcp-jeton-comfyui");
    expect(champ?.attrs.get("type")).toBe("password");
    champ!.value = "jeton-super-secret";
    const enregistrer = parTexte(root, "Enregistrer le jeton")!;
    enregistrer.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.method === "POST"));
    const post = appels.find((appel) => appel.method === "POST");
    expect(post?.url).toBe("/api/secrets");
    const corps = post?.body as { name?: string; value?: string };
    // ⚠️ Le nom est CELUI DU SERVEUR (`src/mcp/jetons.ts`), pas une copie divergente.
    expect(corps?.name).toBe(nomSecretMcp("granolaf", "comfyui"));
    expect(corps?.name).toBe("YUKI_MCP_GRANOLAF__COMFYUI");
    // Le jeton n'est JAMAIS écrit dans la configuration.
    expect(appels.filter((appel) => appel.method === "PUT")).toEqual([]);
    expect(noms.has("YUKI_MCP_GRANOLAF__COMFYUI")).toBe(true);
  });

  it("après envoi, le champ est VIDÉ (le jeton ne reste pas dans le DOM)", async () => {
    const { root, appels } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => parId(root, "mcp-jeton-comfyui") !== null);
    const champ = parId(root, "mcp-jeton-comfyui")!;
    champ.value = "jeton-super-secret";
    parTexte(root, "Enregistrer le jeton")!.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.method === "POST"));
    await laisserTourner(() => texte(root).includes("ne sera plus jamais affiché"));
    // La liste est reconstruite : aucun nœud du DOM ne porte le jeton.
    expect(descendants(root).some((noeud) => noeud.value === "jeton-super-secret")).toBe(false);
    // Et l'état affiché nomme le secret, jamais sa valeur.
    expect(texte(root)).toContain("YUKI_MCP_GRANOLAF__COMFYUI");
    expect(texte(root)).not.toContain("jeton-super-secret");
  });

  it("« ✕ » efface le secret du coffre (DELETE) et l'état le dit", async () => {
    const { root, appels, noms } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      noms: ["YUKI_MCP_GRANOLAF__COMFYUI"],
    });
    await laisserTourner(() => parId(root, "mcp-jeton-effacer-comfyui") !== null);
    expect(texte(root)).toContain("Jeton enregistré au coffre");
    parId(root, "mcp-jeton-effacer-comfyui")!.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.method === "DELETE"));
    const suppression = appels.find((appel) => appel.method === "DELETE");
    expect(suppression?.url).toBe("/api/secrets/YUKI_MCP_GRANOLAF__COMFYUI");
    expect(noms.size).toBe(0);
  });

  it("coffre verrouillé ⇒ la page le DIT (jamais « aucun jeton »)", async () => {
    const root = new Noeud("div");
    const fetchImpl = async (url: string) => {
      if (url === "/api/secrets") {
        return { ok: true, status: 200, json: async () => ({ configured: false, entries: [] }) };
      }
      if (url === "/api/bots") {
        return { ok: true, status: 200, json: async () => ({ bots: [] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          fields: {
            "mcp.serveurs": {
              value: JSON.stringify([{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }]),
              scope: "bot",
            },
          },
        }),
      };
    };
    initMcpBotPanel({
      root: root as never,
      botId: "granolaf",
      botNom: "Granolaf",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await laisserTourner(() => parId(root, "mcp-jeton-comfyui") !== null);
    expect(texte(root)).toContain("Coffre verrouillé");
  });
});

// ─── ⑤ « Tester » interroge la route (lot 4) ────────────────────────────────

describe("⑤ « Tester » appelle la route de test et rend un résultat LISIBLE", () => {
  it("le clic appelle `POST /api/bots/<id>/mcp/test` avec le NOM, et affiche joignable + nombre d'outils", async () => {
    const { root, appels } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => parId(root, "mcp-tester-comfyui") !== null);
    const bouton = parId(root, "mcp-tester-comfyui")!;
    bouton.declencher("click");
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp/test"));
    const post = appels.find((appel) => appel.url === "/api/bots/granolaf/mcp/test");
    expect(post?.method).toBe("POST");
    // ⚠️ Seul le NOM part : aucune URL, AUCUN jeton dans le corps.
    expect(post?.body).toEqual({ nom: "comfyui" });
    expect(JSON.stringify(post?.body)).not.toContain("jeton");
    await laisserTourner(() => (parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "").includes("joignable"));
    const resultat = parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "";
    expect(resultat).toContain("Serveur joignable : 2 outil(s)");
    expect(resultat).toContain("mcp_comfyui_server_info");
    expect(resultat).toContain("REDÉMARRAGE");
  });

  it("serveur injoignable ⇒ message LISIBLE, aucun crash, bouton réutilisable", async () => {
    const { root, appels } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      reponseTest: {
        bot: { id: "granolaf" },
        serveur: { nom: "comfyui", url: "https://comfy.exemple.fr/mcp" },
        joignable: false,
        ok: false,
        nombre: 0,
        outils: [],
        code: "unreachable",
        erreur: "Le serveur MCP est injoignable : https://comfy.exemple.fr/mcp.",
        dureeMs: 3,
      },
    });
    await laisserTourner(() => parId(root, "mcp-tester-comfyui") !== null);
    parId(root, "mcp-tester-comfyui")!.declencher("click");
    await laisserTourner(() =>
      (parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "").includes("injoignable"),
    );
    const resultat = parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "";
    expect(resultat).toContain("Serveur injoignable (unreachable)");
    expect(resultat).toContain("injoignable");
    // Le bouton redevient cliquable (pas de bouton mort après un échec).
    expect(parId(root, "mcp-tester-comfyui")?.disabled).toBe(false);
    expect(appels.filter((appel) => appel.url === "/api/bots/granolaf/mcp/test").length).toBe(1);
  });

  it("la route de test refuse (503) ⇒ message lisible, jamis un crash", async () => {
    const { root } = monter({
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      statutTest: 503,
    });
    await laisserTourner(() => parId(root, "mcp-tester-comfyui") !== null);
    parId(root, "mcp-tester-comfyui")!.declencher("click");
    await laisserTourner(() =>
      (parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "").includes("Test impossible"),
    );
    expect(parId(root, "mcp-test-resultat-comfyui")?.textContent ?? "").toContain(
      "pas de client MCP côté serveur",
    );
  });

  it("le texte DIT avant le clic ce que le test fait, et qu'il ne change RIEN à chaud", async () => {
    const { root, appels } = monter();
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/secrets"));
    const visible = texte(root);
    expect(visible).toContain(TEXTE_TEST_MCP);
    expect(TEXTE_TEST_MCP).toContain("initialize + tools/list");
    expect(TEXTE_TEST_MCP).toContain("jamais renvoyé");
    expect(TEXTE_TEST_MCP).toContain("redémarrage");
    // Aucun serveur déclaré ⇒ le panneau le dit (pas de section muette).
    expect(visible).toContain("Aucun serveur déclaré : ajoutez-en un pour pouvoir le tester.");
  });

  it("la page DIT que les outils sont découverts au DÉMARRAGE", async () => {
    const { root, appels } = monter();
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/config"));
    const visible = texte(root);
    expect(visible).toContain("découverts AU DÉMARRAGE du gateway");
    expect(visible).toContain("après un redémarrage");
    expect(visible).toContain("n'en obtient aucun dans tous les cas");
  });
});

// ─── ⑤ bis l'ÉTAT par serveur (GET /api/bots/<id>/mcp) ─────────────────────

describe("⑤ bis l'onglet AFFICHE l'état par serveur (joignable / échec / nb d'outils)", () => {
  it("serveur OK ⇒ « Joignable — N outil(s) » et les noms exposés", async () => {
    const { root, appels } = monter({
      capacites: ["mcp"],
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      etatServeurs: [
        {
          nom: "comfyui",
          url: "https://comfy.exemple.fr/mcp",
          ok: true,
          outils: ["mcp_comfyui_server_info", "mcp_comfyui_creer_image_test"],
        },
      ],
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp"));
    await laisserTourner(() => parId(root, "mcp-etat-comfyui") !== null);
    const etat = parId(root, "mcp-etat-comfyui")!;
    expect(texte(etat)).toContain("Joignable — 2 outil(s)");
    expect(texte(etat)).toContain("mcp_comfyui_server_info");
  });

  it("serveur en échec ⇒ le code ET le message d'erreur lisible sont affichés", async () => {
    const { root, appels } = monter({
      capacites: ["mcp"],
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      etatServeurs: [
        {
          nom: "comfyui",
          url: "https://comfy.exemple.fr/mcp",
          ok: false,
          outils: [],
          code: "not_configured",
          erreur: "Aucun jeton dans le coffre pour ce serveur MCP : renseignez le secret « YUKI_MCP_GRANOLAF__COMFYUI ».",
        },
      ],
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp"));
    await laisserTourner(() => parId(root, "mcp-etat-comfyui") !== null);
    const etat = parId(root, "mcp-etat-comfyui")!;
    expect(texte(etat)).toContain("Échec (not_configured)");
    expect(texte(etat)).toContain("YUKI_MCP_GRANOLAF__COMFYUI");
  });

  it("état indisponible (409) ⇒ la page le DIT, jamais un état vide silencieux", async () => {
    const { root, appels } = monter({
      capacites: ["mcp"],
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      statutEtat: 409,
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp"));
    await laisserTourner(() => texte(root).includes("État indisponible"));
    expect(texte(root)).toContain("pas de découverte MCP au démarrage");
  });

  it("capacité MCP inactive ⇒ l'état le DIT (aucun outil mcp_* pour ce bot)", async () => {
    const { root, appels } = monter({
      capacites: [],
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
      etatCapacite: false,
      etatServeurs: [
        { nom: "comfyui", url: "https://comfy.exemple.fr/mcp", ok: true, outils: [] },
      ],
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp"));
    await laisserTourner(() => texte(root).includes("Capacité MCP INACTIVE"));
  });

  it("aucun bouton « réessayer la découverte » : l'écran DIT pourquoi (allowlist figée)", async () => {
    const { root, appels } = monter({
      capacites: ["mcp"],
      serveurs: [{ nom: "comfyui", url: "https://comfy.exemple.fr/mcp" }],
    });
    await laisserTourner(() => appels.some((appel) => appel.url === "/api/bots/granolaf/mcp"));
    expect(texte(root)).toContain(TEXTE_ETAT_MCP);
    expect(TEXTE_ETAT_MCP).toContain("figée au démarrage");
    expect(TEXTE_ETAT_MCP).toContain("redémarrez");
    // Aucun contrôle dont le libellé promet une découverte à chaud.
    const libelles = descendants(root)
      .filter((noeud) => noeud.tag === "button" || noeud.tag === "a")
      .map((noeud) => noeud.textContent);
    expect(libelles.some((libelle) => /découverte/i.test(libelle))).toBe(false);
  });
});

// ─── ⑥ gardes CSP ─────────────────────────────────────────────────────────

describe("⑥ gardes CSP sur les modules MCP de l'interface", () => {
  it("aucun innerHTML, aucun `.style.`, aucun `setAttribute(\"style\"`, aucun window.confirm(", () => {
    for (const nom of ["mcp-bot.js", "jetons-mcp-bot.js"]) {
      const source = lire(nom);
      expect(source, nom).not.toContain("innerHTML");
      expect(source, nom).not.toContain("window.confirm(");
      expect(source, nom).not.toContain(".style.");
      expect(source, nom).not.toContain('setAttribute("style"');
    }
    // Le markup de la page ne porte aucun `style=`.
    expect(BOTS_HTML).not.toMatch(/\sstyle=/);
  });
});
