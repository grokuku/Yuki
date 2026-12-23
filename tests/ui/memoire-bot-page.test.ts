/**
 * ONGLET « MÉMOIRE » DE `/bots?b=<id>` — le bloc « Mémoire durable » DU BOT.
 *
 * Ce que ce fichier VERROUILLE :
 *  ① la page d'un bot porte `#memory-root` dans `panel-memoire`, et `config.js`
 *    monte `initMemoryPanel` pour TOUT bot résolu (aucune condition sur un bot
 *    particulier) ;
 *  ② le panneau monte le composant EXISTANT (`creerBlocMemoire`) sur les routes
 *    DU BOT : `GET /api/bots/grolaf/memory` — jamais `/api/memory` (la pile) ;
 *  ③ les souvenirs rendus sont ceux de GROLAF, jamais ceux de yuki ;
 *  ④ la réinitialisation depuis la page d'un bot écrit sur
 *    `/api/bots/grolaf/memory/reset` (et passe par `HolafModal`, jamais
 *    `window.confirm`) ;
 *  ⑤ le bloc de `/config` reste monté sur `/api/memory` (mémoire de la pile) ;
 *  ⑥ CSP inchangée dans le composant (pas de HTML brut, pas de style en ligne).
 *
 * ⚠️ DOM SIMULÉ : Vitest tourne en `environment: "node"` (ni jsdom ni
 * happy-dom). ⚠️ `main()` de `config.js` n'est jamais exécuté par les tests : le
 * montage réel est couvert par `tsc` + la garde statique ci-dessous.
 * ⚠️ Échoue sans le code : `initMemoryPanel` n'existe pas.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initMemoryPanel } from "../../public/ui/personality-panel.js";

const lire = (nom: string): string =>
  readFileSync(join(process.cwd(), "public", "ui", nom), "utf8");

const BOTS_HTML = lire("bots.html");
const CONFIG_JS = lire("config.js");
const PANEL_JS = lire("personality-panel.js");

// ─── DOM minimal ───────────────────────────────────────────────────────────

class Noeud {
  tag: string;
  children: Noeud[];
  parent: Noeud | null;
  attrs: Map<string, string>;
  textePropre: string;
  className: string;
  hidden: boolean;
  disabled: boolean;
  listeners: Map<string, Array<(evenement?: unknown) => void>>;

  constructor(tag: string) {
    this.tag = tag;
    this.children = [];
    this.parent = null;
    this.attrs = new Map();
    this.textePropre = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.listeners = new Map();
  }

  get textContent(): string {
    return this.textePropre;
  }

  /** ⚠️ Comme dans le vrai DOM : vider le texte vide aussi les enfants. */
  set textContent(valeur: string) {
    this.textePropre = String(valeur);
    if (this.textePropre === "") {
      for (const enfant of this.children) enfant.parent = null;
      this.children = [];
    }
  }

  setAttribute(nom: string, valeur: unknown): void {
    this.attrs.set(nom, String(valeur));
  }

  getAttribute(nom: string): string | null {
    return this.attrs.get(nom) ?? null;
  }

  append(...noeuds: Noeud[]): void {
    for (const noeud of noeuds) {
      noeud.parent = this;
      this.children.push(noeud);
    }
  }

  addEventListener(type: string, fn: (evenement?: unknown) => void): void {
    const liste = this.listeners.get(type) ?? [];
    liste.push(fn);
    this.listeners.set(type, liste);
  }

  declencher(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

function descendants(racine: Noeud): Noeud[] {
  const sortie: Noeud[] = [];
  for (const enfant of racine.children) sortie.push(enfant, ...descendants(enfant));
  return sortie;
}

/** Texte visible d'un sous-arbre (texte propre + nœuds texte). */
function texte(racine: Noeud): string {
  const morceaux = [racine.textePropre];
  for (const enfant of racine.children) morceaux.push(texte(enfant));
  return morceaux.filter((morceau) => morceau !== "").join(" · ");
}

/** Bouton dont le libellé contient la chaîne donnée. */
function bouton(racine: Noeud, libelle: string): Noeud | null {
  return (
    descendants(racine).find(
      (noeud) => noeud.tag === "button" && noeud.textePropre.includes(libelle),
    ) ?? null
  );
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
      noeud.textePropre = contenu;
      return noeud;
    },
    getElementById: () => null,
  };
});

afterEach(async () => {
  // Les chaînes `void (async () => …)()` finissent APRÈS le test : on les laisse
  // se terminer avant de retirer le DOM simulé.
  for (let essai = 0; essai < 10; essai += 1) {
    await new Promise((resoudre) => setTimeout(resoudre, 0));
  }
  (globalThis as Record<string, unknown>).document = DOM_PRECEDENT.document;
  (globalThis as Record<string, unknown>).Node = DOM_PRECEDENT.Node;
});

// ─── API simulée ───────────────────────────────────────────────────────────

const SOUVENIR_GROLAF = "Grolaf retient que la bière est tiède";
const SOUVENIR_YUKI = "Yuki retient que les crêpes sont bonnes";

interface Appel {
  url: string;
  method: string;
}

function apiSimulee() {
  const appels: Appel[] = [];
  const HolafFetch = {
    async get(url: string) {
      appels.push({ url, method: "GET" });
      if (url !== "/api/bots/grolaf/memory") {
        // Toute autre URL (dont `/api/memory`, la PILE) est une ERREUR : le
        // panneau d'un bot ne doit jamais lire la mémoire de la pile.
        throw new Error(`URL inattendue : ${url}`);
      }
      return {
        bot: "grolaf",
        nom: "Grolaf",
        entries: 1,
        archiveDir: "/state/bots/grolaf/memory-archive",
        recent: [
          {
            id: "souv-grolaf-1",
            at: "2026-12-01T10:00:00.000Z",
            cat: "preference",
            text: SOUVENIR_GROLAF,
            source: "conversation",
          },
        ],
        consolidation: null,
      };
    },
    async post(url: string) {
      appels.push({ url, method: "POST" });
      return { reset: true, archived: true, entries: 1, archivePath: "/state/bots/grolaf/x" };
    },
    async delete(url: string) {
      appels.push({ url, method: "DELETE" });
      return { setAside: true, message: "Souvenir mis de côté." };
    },
  };
  const confirmations: string[] = [];
  const HolafModal = {
    async confirm(titre: string) {
      confirmations.push(titre);
      return true;
    },
  };
  return { HolafFetch, HolafModal, appels, confirmations };
}

// ─── ① montage dans l'onglet Mémoire de la page d'un bot ───────────────────

describe("① onglet « Mémoire » de /bots?b=<id>", () => {
  it("le panneau `panel-memoire` porte le conteneur `memory-root`", () => {
    const match = /<section[^>]*id="panel-memoire"[^>]*>([\s\S]*?)<\/section>/.exec(BOTS_HTML);
    expect(match).not.toBeNull();
    const contenu = match![1];
    expect(contenu).toContain('id="memory-root"');
    // Les réglages `memory.*` du bot restent là (aucun réglage nouveau).
    expect(contenu).toContain('id="group-memoire"');
  });

  it("`config.js` monte `initMemoryPanel` pour TOUT bot résolu (aucune condition de bot)", () => {
    const source = CONFIG_JS;
    expect(source).toContain('document.getElementById("memory-root")');
    expect(source).toContain(
      'if (botDeLaMemoire !== "" && memoryRoot) {\n      initMemoryPanel({',
    );
    // Le bot vient du bot AFFICHÉ, jamais d'une constante.
    expect(source).toMatch(/const botDeLaMemoire = PAGE_BOT \? \(botCourant\?\.id \?\? ""\) : "";/);
    expect(source).not.toMatch(/botDeLaMemoire\s*===\s*"/);
  });

  it("le bloc de `/config` reste monté sur la mémoire de la PILE", () => {
    expect(PANEL_JS).toContain('const BASE_MEMOIRE_PILE = "/api/memory"');
    expect(CONFIG_JS).toMatch(/if \(!PAGE_BOT && personalityRoot\) \{\n\s+initPersonalityPanel\(/);
  });
});

// ─── ②③ le panneau rend la mémoire DU BOT ──────────────────────────────────

describe("②③ panneau mémoire d'un bot (`initMemoryPanel`)", () => {
  it("lit `/api/bots/grolaf/memory` et rend les souvenirs DE GROLAF", async () => {
    const api = apiSimulee();
    const root = new Noeud("div");
    initMemoryPanel({
      root,
      HolafFetch: api.HolafFetch,
      HolafModal: api.HolafModal,
      botId: "grolaf",
      botNom: "Grolaf",
    });
    for (let essai = 0; essai < 5; essai += 1) {
      await new Promise((resoudre) => setTimeout(resoudre, 0));
    }

    // ② la route appelée est celle DU BOT (jamais `/api/memory`).
    expect(api.appels.map((a) => a.url)).toContain("/api/bots/grolaf/memory");
    expect(api.appels.some((a) => a.url === "/api/memory")).toBe(false);

    // ③ le contenu rendu est celui de grolaf, et celui de yuki n'y est pas.
    const rendu = texte(root);
    expect(rendu).toContain("Mémoire durable");
    expect(rendu).toContain(SOUVENIR_GROLAF);
    expect(rendu).not.toContain(SOUVENIR_YUKI);
    expect(rendu).toContain("Grolaf");
    expect(rendu).toContain("/state/bots/grolaf/memory-archive");
  });

  it("sans identifiant de bot, rien n'est monté (jamais la mémoire d'un autre)", () => {
    const api = apiSimulee();
    const root = new Noeud("div");
    initMemoryPanel({
      root,
      HolafFetch: api.HolafFetch,
      HolafModal: api.HolafModal,
      botId: "",
    });
    expect(api.appels).toEqual([]);
    expect(texte(root)).toBe("");
  });
});

// ─── ④ les écritures du panneau visent le bot, via HolafModal ──────────────

describe("④ écritures du panneau d'un bot", () => {
  it("« Réinitialiser la mémoire » poste sur `/api/bots/grolaf/memory/reset`", async () => {
    const api = apiSimulee();
    const root = new Noeud("div");
    initMemoryPanel({
      root,
      HolafFetch: api.HolafFetch,
      HolafModal: api.HolafModal,
      botId: "grolaf",
      botNom: "Grolaf",
    });
    for (let essai = 0; essai < 5; essai += 1) {
      await new Promise((resoudre) => setTimeout(resoudre, 0));
    }
    const reset = bouton(root, "Réinitialiser la mémoire");
    expect(reset).not.toBeNull();
    expect(reset!.disabled).toBe(false);
    reset!.declencher("click");
    for (let essai = 0; essai < 10; essai += 1) {
      await new Promise((resoudre) => setTimeout(resoudre, 0));
    }
    expect(api.confirmations.length).toBe(1);
    expect(api.appels.some((a) => a.method === "POST" && a.url === "/api/bots/grolaf/memory/reset")).toBe(
      true,
    );
    expect(api.appels.some((a) => a.url === "/api/memory/reset")).toBe(false);
  });

  it("« Mettre de côté » supprime sur `/api/bots/grolaf/memory/entry/<id>`", async () => {
    const api = apiSimulee();
    const root = new Noeud("div");
    initMemoryPanel({
      root,
      HolafFetch: api.HolafFetch,
      HolafModal: api.HolafModal,
      botId: "grolaf",
      botNom: "Grolaf",
    });
    for (let essai = 0; essai < 5; essai += 1) {
      await new Promise((resoudre) => setTimeout(resoudre, 0));
    }
    const mettre = bouton(root, "Mettre de côté");
    expect(mettre).not.toBeNull();
    mettre!.declencher("click");
    for (let essai = 0; essai < 10; essai += 1) {
      await new Promise((resoudre) => setTimeout(resoudre, 0));
    }
    expect(api.confirmations.length).toBe(1);
    expect(
      api.appels.some(
        (a) => a.method === "DELETE" && a.url === "/api/bots/grolaf/memory/entry/souv-grolaf-1",
      ),
    ).toBe(true);
  });
});

// ─── ⑥ CSP ─────────────────────────────────────────────────────────────────

describe("⑥ CSP inchangée dans le composant", () => {
  it("aucun HTML brut, aucun style en ligne, aucun window.confirm", () => {
    expect(PANEL_JS).not.toContain("innerHTML");
    expect(PANEL_JS).not.toContain(".style.");
    expect(PANEL_JS).not.toContain('setAttribute("style"');
    expect(PANEL_JS).not.toContain("window.confirm(");
    expect(CONFIG_JS).not.toContain("window.confirm(");
  });
});
