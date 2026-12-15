/**
 * INTERRUPTEUR DISCORD / MATTERMOST — IL EXISTE POUR **TOUS** LES BOTS.
 *
 * ⚠️ RETOUR UTILISATEUR (2026-12-15 15:20) : « je rêve ou pour Yuki (l'agent de
 * base) je ne peux pas désactiver discord/mattermost ? »
 *
 * DEUX PANNEAUX, UN SEUL GESTE :
 *  - le bot de la PILE (`botId === botDuRun`, donc `yuki`, premier par `ordre`)
 *    est rendu par `initChatPanel` → `renderPlatform` : l'interrupteur est
 *    `#chat-<plateforme>-enabled` (`public/ui/chat-panel.js`, branche instance) ;
 *  - TOUT autre bot est rendu par `initChatPanelBot` : l'interrupteur est
 *    `#chat-bot-<plateforme>-enabled`.
 * L'interrupteur écrit `chat.<plateforme>.enabled` (`scope: bot`) sur
 * `PUT /api/bots/<id>/config` — JAMAIS sur `/api/config` (qui le refuse).
 *
 * Ce que ce fichier prouve (et qui ÉCHOUE sur le code d'avant le correctif du
 * 2026-12-15 pour les points ① et ⑥) :
 *  ① l'interrupteur existe pour `yuki` (bot du run) ET pour n'importe quel autre
 *    bot de la liste (grolaf, granolaf) ;
 *  ② il écrit sur la route DU BOT (`/api/bots/yuki/config`), jamais `/api/config` ;
 *  ③ désactiver ⇒ `plateformes.discord = false` relu, et la bannière « aucun
 *    jeton » de la barre latérale DISPARAÎT ;
 *  ④ idem Mattermost (les deux interrupteurs sont symétriques) ;
 *  ⑤ le libellé NOMME la plateforme et le bot, et n'AFFIRME pas l'activation
 *    (l'ancien « Plateforme activée pour yuki » se lisait « c'est activé ») ;
 *  ⑥ état illisible ⇒ bouton DÉSACTIVÉ + « État inconnu » (jamais un
 *    « Désactivée » inventé qui écrirait « on » au clic).
 *
 * ⚠️ DOM SIMULÉ : Vitest tourne en `environment: "node"` (ni jsdom ni happy-dom).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initChatPanel } from "../../public/ui/chat-panel.js";
import {
  plateformesActives,
  plateformesAvertissements,
} from "../../public/ui/chat-mode.js";
import { etatPlateformesDepuisFaits } from "../../public/ui/plateformes-bot.js";

// ─── DOM minimal (même principe que `tests/ui/plateformes-par-bot.test.ts`) ──

class Noeud {
  tag: string;
  children: Noeud[];
  parent: Noeud | null;
  attrs: Map<string, string>;
  textContent: string;
  className: string;
  hidden: boolean;
  disabled: boolean;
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
    this.valueInterne = "";
    this.listeners = new Map();
  }

  setAttribute(nom: string, valeur: unknown): void {
    this.attrs.set(nom, String(valeur));
    if (nom === "disabled") this.disabled = true;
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

afterEach(() => {
  (globalThis as Record<string, unknown>).document = DOM_PRECEDENT.document;
  (globalThis as Record<string, unknown>).Node = DOM_PRECEDENT.Node;
});

// ─── Serveur simulé, avec l'état RÉEL des deux interrupteurs du bot du run ──

interface Appel {
  url: string;
  method: string;
  body: unknown;
}

/** Interrupteurs du bot de la PILE (ce que `GET /api/chat/status` rapporte). */
interface EtatRun {
  mattermost: boolean;
  discord: boolean;
}

/** Vue d'une plateforme pour `GET /api/chat/status` (aucun jeton enregistré). */
function vuePlateforme(active: boolean) {
  return {
    active,
    jetonEnregistre: false,
    plateforme: { etat: "off", raison: "" },
    synchronisation: {},
    miroir: {},
    canaux: [],
    url: "",
    guildId: "",
    maxUploadBytes: 8 * 1024 * 1024,
    intentMessageContent: null,
  };
}

/**
 * Serveur simulé : `GET /api/chat/status` décrit le bot du RUN, et
 * `PUT /api/bots/<id>/config` change réellement SON interrupteur (comme le
 * gateway le fait) — la relecture qui suit doit donc dire la VÉRITÉ.
 */
function serveur(options: {
  botId: string;
  etat?: EtatRun;
  /** Simule une lecture d'état impossible (panne du gateway). */
  statutEnPanne?: boolean;
  /** Bot « quelconque » (panneau par bot) : champs de SA configuration. */
  botConfig?: { mattermost: boolean; discord: boolean };
}) {
  const appels: Appel[] = [];
  const etat: EtatRun = {
    mattermost: options.etat?.mattermost === true,
    discord: options.etat?.discord === true,
  };
  const botConfig = {
    mattermost: options.botConfig?.mattermost === true,
    discord: options.botConfig?.discord === true,
  };
  const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    appels.push({ url, method, body });

    if (url === "/api/chat/status") {
      if (options.statutEnPanne === true) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ message: "base illisible" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          mode: "local",
          plateformes: { mattermost: etat.mattermost, discord: etat.discord },
          plateforme: { etat: "off", raison: "" },
          creation: { autorisee: true },
          distant: { agents: "desactive", outils: "desactive" },
          mattermost: vuePlateforme(etat.mattermost),
          discord: vuePlateforme(etat.discord),
        }),
      };
    }

    const cheminConfig = `/api/bots/${encodeURIComponent(options.botId)}/config`;
    if (url === cheminConfig && method === "PUT") {
      const patch = (body ?? {}) as Record<string, unknown>;
      for (const plateforme of ["mattermost", "discord"] as const) {
        const valeur = patch[`chat.${plateforme}.enabled`];
        if (valeur === "on" || valeur === "off") {
          if (options.botConfig !== undefined) {
            botConfig[plateforme] = valeur === "on";
          } else {
            etat[plateforme] = valeur === "on";
          }
        }
      }
      return { ok: true, status: 200, json: async () => ({ bot: { id: options.botId } }) };
    }
    if (url === cheminConfig && method === "GET") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          bot: { id: options.botId },
          fields: {
            "chat.mattermost.enabled": {
              value: botConfig.mattermost ? "on" : "off",
              scope: "bot",
            },
            "chat.discord.enabled": { value: botConfig.discord ? "on" : "off", scope: "bot" },
            "chat.discord.guildId": { value: "", scope: "bot" },
            "chat.discord.maxUploadBytes": { value: 8 * 1024 * 1024, scope: "bot" },
            "chat.mattermost.url": { value: "", scope: "bot" },
          },
          plateformes: null,
        }),
      };
    }
    if (url === "/api/secrets") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ configured: true, entries: [] }),
      };
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ message: `route inattendue ${url}` }),
    };
  };
  return { appels, fetchImpl, etat };
}

/** Laisse tourner les promesses déclenchées par un clic (`void (async () => …)()`). */
async function laisserTourner(verifier: () => boolean): Promise<void> {
  for (let essai = 0; essai < 80; essai += 1) {
    if (verifier()) return;
    await new Promise((resoudre) => setTimeout(resoudre, 0));
  }
  throw new Error("la condition attendue ne s'est jamais réalisée");
}

// ─── ① / ② Yuki (bot du run) : l'interrupteur existe et vise SA route ───────

describe("bot du run (yuki, premier par ordre) — interrupteur de plateforme", () => {
  it("Discord : l'interrupteur existe et écrit sur /api/bots/yuki/config", async () => {
    const racine = new Noeud("div");
    const { appels, fetchImpl } = serveur({
      botId: "yuki",
      etat: { mattermost: false, discord: true },
    });
    initChatPanel({
      root: racine as never,
      fetchImpl: fetchImpl as never,
      botId: "yuki",
      botNom: "Yuki",
      botDuRun: "yuki",
      botDemarre: true,
    });

    const interrupteur = parId(racine, "chat-discord-enabled");
    expect(interrupteur).not.toBeNull();
    // L'état vient du SERVEUR (`plateformes.discord`), jamais d'une supposition.
    await laisserTourner(() => interrupteur!.attrs.get("aria-pressed") === "true");

    interrupteur!.declencher("click");
    await laisserTourner(() => interrupteur!.attrs.get("aria-pressed") === "false");

    const ecriture = appels.find((appel) => appel.method === "PUT");
    expect(ecriture?.url).toBe("/api/bots/yuki/config");
    expect(ecriture?.body).toEqual({ "chat.discord.enabled": "off" });
    // ⚠️ JAMAIS la route d'instance : elle refuse une clé `scope: bot`.
    expect(appels.some((appel) => appel.url === "/api/config")).toBe(false);

    // Relecture après écriture : l'état affiché est celui du serveur.
    expect(interrupteur!.attrs.get("aria-pressed")).toBe("false");
    expect(interrupteur!.textContent).toBe("Désactivée");
    expect(interrupteur!.disabled).toBe(false);
  });

  it("Mattermost : l'interrupteur existe et écrit sur /api/bots/yuki/config", async () => {
    const racine = new Noeud("div");
    const { appels, fetchImpl } = serveur({
      botId: "yuki",
      etat: { mattermost: true, discord: false },
    });
    initChatPanel({
      root: racine as never,
      fetchImpl: fetchImpl as never,
      botId: "yuki",
      botNom: "Yuki",
      botDuRun: "yuki",
      botDemarre: true,
    });

    const interrupteur = parId(racine, "chat-mattermost-enabled");
    expect(interrupteur).not.toBeNull();
    await laisserTourner(() => interrupteur!.attrs.get("aria-pressed") === "true");

    interrupteur!.declencher("click");
    await laisserTourner(() => interrupteur!.attrs.get("aria-pressed") === "false");

    const ecriture = appels.find((appel) => appel.method === "PUT");
    expect(ecriture?.url).toBe("/api/bots/yuki/config");
    expect(ecriture?.body).toEqual({ "chat.mattermost.enabled": "off" });
    expect(appels.some((appel) => appel.url === "/api/config")).toBe(false);
    expect(interrupteur!.textContent).toBe("Désactivée");
  });

  it("désactiver ⇒ plateformes.discord = false, et plus AUCUNE bannière « aucun jeton »", async () => {
    const racine = new Noeud("div");
    const { fetchImpl, etat } = serveur({
      botId: "yuki",
      etat: { mattermost: false, discord: true },
    });
    initChatPanel({
      root: racine as never,
      fetchImpl: fetchImpl as never,
      botId: "yuki",
      botNom: "Yuki",
      botDuRun: "yuki",
      botDemarre: true,
    });

    const interrupteur = parId(racine, "chat-discord-enabled")!;
    await laisserTourner(() => interrupteur.attrs.get("aria-pressed") === "true");

    // ⚠️ Ce que la barre latérale lit pour le bot du run (`depuisPile` : yuki).
    const avant = etatPlateformesDepuisFaits({
      botId: "yuki",
      botDuRun: "yuki",
      statutPile: {
        plateformes: { mattermost: false, discord: etat.discord },
        discord: { active: etat.discord, jetonEnregistre: false },
        mattermost: { active: false, jetonEnregistre: false },
      },
    });
    expect(plateformesActives(avant)).toEqual(["discord"]);
    expect(plateformesAvertissements(avant).join(" ")).toContain("ACTIVÉ mais aucun jeton");

    interrupteur.declencher("click");
    await laisserTourner(() => interrupteur.attrs.get("aria-pressed") === "false");

    // L'interrupteur du serveur est bien éteint (relu, pas supposé).
    expect(etat.discord).toBe(false);

    const apres = etatPlateformesDepuisFaits({
      botId: "yuki",
      botDuRun: "yuki",
      statutPile: {
        plateformes: { mattermost: false, discord: etat.discord },
        discord: { active: etat.discord, jetonEnregistre: false },
        mattermost: { active: false, jetonEnregistre: false },
      },
    });
    expect(plateformesActives(apres)).toEqual([]);
    expect(plateformesAvertissements(apres)).toEqual([]);
  });

  it("le libellé NOMME la plateforme et le bot, et n'AFFIRME pas l'activation", async () => {
    const racine = new Noeud("div");
    const { fetchImpl } = serveur({
      botId: "yuki",
      etat: { mattermost: false, discord: true },
    });
    initChatPanel({
      root: racine as never,
      fetchImpl: fetchImpl as never,
      botId: "yuki",
      botNom: "Yuki",
      botDuRun: "yuki",
      botDemarre: true,
    });
    await laisserTourner(
      () =>
        parId(racine, "chat-discord-enabled")?.attrs.get("aria-pressed") === "true",
    );

    const labels = descendants(racine)
      .filter((noeud) => noeud.tag === "label")
      .map((noeud) => noeud.textContent);
    expect(labels).toContain("Activer Discord pour Yuki");
    expect(labels).toContain("Activer Mattermost pour Yuki");
    // ⚠️ L'ancien titre affirmait l'activation ET ne nommait pas la plateforme.
    expect(texte(racine)).not.toContain("Plateforme activée pour");
  });

  it("état illisible ⇒ bouton DÉSACTIVÉ et « État inconnu » (jamais « Désactivée »)", async () => {
    const racine = new Noeud("div");
    const { fetchImpl, appels } = serveur({ botId: "yuki", statutEnPanne: true });
    initChatPanel({
      root: racine as never,
      fetchImpl: fetchImpl as never,
      botId: "yuki",
      botNom: "Yuki",
      botDuRun: "yuki",
      botDemarre: true,
    });

    const interrupteur = parId(racine, "chat-discord-enabled")!;
    expect(interrupteur).not.toBeNull();
    await laisserTourner(() => interrupteur.textContent === "État inconnu");
    expect(interrupteur.disabled).toBe(true);
    expect(interrupteur.attrs.get("aria-pressed")).toBe("false");
    // Un clic sur un état inconnu n'écrit RIEN (l'utilisateur ne peut pas allumer
    // à l'aveugle une plateforme qu'il croit éteinte).
    interrupteur.declencher("click");
    await new Promise((resoudre) => setTimeout(resoudre, 10));
    expect(appels.some((appel) => appel.method === "PUT")).toBe(false);
  });
});

// ─── ④ N'IMPORTE QUEL autre bot de la liste ────────────────────────────────

describe("n'importe quel bot de la liste — l'interrupteur existe aussi", () => {
  for (const [botId, botNom] of [
    ["grolaf", "Grolaf"],
    ["granolaf", "Granolaf"],
    ["kohai", "Kohai"],
    ["logora", "Logora"],
  ] as const) {
    it(`${botId} : interrupteurs Discord ET Mattermost, écrits sur SA route`, async () => {
      const racine = new Noeud("div");
      const { appels, fetchImpl } = serveur({
        botId,
        botConfig: { mattermost: false, discord: true },
      });
      initChatPanel({
        root: racine as never,
        fetchImpl: fetchImpl as never,
        botId,
        botNom,
        botDuRun: "yuki",
        botDemarre: false,
      });

      const discord = parId(racine, "chat-bot-discord-enabled");
      const mattermost = parId(racine, "chat-bot-mattermost-enabled");
      expect(discord).not.toBeNull();
      expect(mattermost).not.toBeNull();
      await laisserTourner(() => discord!.attrs.get("aria-pressed") === "true");

      discord!.declencher("click");
      await laisserTourner(() => discord!.attrs.get("aria-pressed") === "false");

      const ecriture = appels.find((appel) => appel.method === "PUT");
      expect(ecriture?.url).toBe(`/api/bots/${botId}/config`);
      expect(ecriture?.body).toEqual({ "chat.discord.enabled": "off" });
      expect(appels.some((appel) => appel.url === "/api/config")).toBe(false);
      // Le panneau par bot n'appelle AUCUNE route d'instance.
      expect(appels.some((appel) => appel.url === "/api/chat/status")).toBe(false);
    });
  }
});
