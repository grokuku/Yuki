/**
 * MÉMOIRE PAR BOT — `/api/bots/<id>/memory…` (même convention que
 * `/api/bots/<id>/consignes`).
 *
 * Ce que ce fichier VERROUILLE :
 *  ① `GET /api/bots/grolaf/memory` rend la mémoire de GROLAF, jamais celle de
 *    `yuki` (deux stores, deux fichiers, deux services distincts) ;
 *  ② un bot INCONNU est un refus 404 NOMMÉ (`bot_inconnu`) — jamais un 500,
 *    jamais un repli silencieux sur la mémoire de la pile ;
 *  ③ sans identifiant de bot, `GET /api/memory` garde EXACTEMENT son
 *    comportement (mémoire du bot de la pile) ;
 *  ④ les ÉCRITURES (reset, mise de côté d'une entrée, versions, restauration)
 *    sont PAR BOT : elles n'affectent jamais l'autre bot ;
 *  ⑤ le bot de la pile par la route par bot (`/api/bots/yuki/memory`) se
 *    comporte comme `/api/memory` (même port, même réponse).
 *
 * ⚠️ Échoue sur le code d'origine : `/api/bots/<id>/memory` n'existait pas
 * (`isMemoryPath` ne reconnaissait que `/api/memory*`).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../../src/gateway/app.js";
import type { Env } from "../../src/config/env.js";
import type { GpuReport } from "../../src/types/gpu.js";
import {
  botDeCheminMemoire,
  handleMemoryRequest,
  isMemoryPath,
  type ConsolidationAdminPort,
  type MemoryApiDeps,
  type MemoryBotAdmin,
} from "../../src/gateway/routes/memory.js";
import {
  MEMORY_ARCHIVE_DIR_NAME,
  MemoryIndex,
  MemoryService,
  MemoryStore,
} from "../../src/memory/index.js";
import { createLogger } from "../../src/observability/logger.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const WRITE_HEADERS = { "x-yuki-config": "1", "content-type": "application/json" };
const PILE = "yuki";
const AUTRE = "grolaf";
const SOUVENIR_PILE = "SOUVENIR_DE_YUKI_UNIQUEMENT";
const SOUVENIR_AUTRE = "SOUVENIR_DE_GROLAF_UNIQUEMENT";

interface BotFixture {
  readonly botId: string;
  readonly dir: string;
  readonly store: MemoryStore;
  readonly service: MemoryService;
  readonly consolidation: ConsolidationAdminPort & { restaurations: string[] };
}

function fixture(botId: string): BotFixture {
  const dir = mkdtempSync(join(tmpdir(), `yuki-memory-bot-${botId}-`));
  tempDirs.push(dir);
  const quiet = createLogger({ level: "error", sink: () => undefined, secretValues: [] });
  const store = MemoryStore.open({ path: join(dir, "memory.jsonl"), logger: quiet });
  const index = new MemoryIndex({ path: join(dir, "memory-index.sqlite"), logger: quiet });
  const service = new MemoryService({
    store,
    index,
    logger: quiet,
    enabled: () => true,
    bounds: () => ({ topK: 5, budgetChars: 8000, timeoutMs: 500 }),
  });
  const restaurations: string[] = [];
  const consolidation: ConsolidationAdminPort & { restaurations: string[] } = {
    restaurations,
    etat: () => ({
      actif: true,
      cron: "0 3 * * 0",
      fuseau: "Europe/Paris",
      budgetTokens: 200_000,
      retention: 12,
      prochainPassage: null,
      dernierPassage: null,
      enCours: false,
      versions: [
        {
          nom: botId === PILE ? "2026-01-04_0300" : "2026-02-01_0300",
          at: "2026-02-01T03:00:00.000Z",
          entreesAvant: 1,
          entreesApres: 1,
          operations: 0,
          applique: false,
          chemin: join(dir, "consolidation", "x"),
        },
      ],
      dernierRapport: null,
      archiveDir: join(dir, "consolidation"),
    }),
    telechargerVersion: (nom) => ({
      nom: String(nom),
      contenu: `{"bot":"${botId}"}\n`,
      octets: String(botId).length + 12,
    }),
    restaurerVersion: (nom) => {
      restaurations.push(String(nom));
      return { nom: String(nom), entrees: 1, octets: 32 };
    },
    dernierRapport: () => null,
  };
  return { botId, dir, store, service, consolidation };
}

interface Harness {
  deps: MemoryApiDeps;
  pile: BotFixture;
  autre: BotFixture;
  /** Bot créé APRÈS le démarrage (absent de `pourBot`) : « bot inconnu ». */
  readonly inconnu: string;
}

function harness(): Harness {
  const pile = fixture(PILE);
  const autre = fixture(AUTRE);
  const logger = createLogger({ level: "error", sink: () => undefined, secretValues: [] });
  const parBot: Record<string, MemoryBotAdmin> = {
    [PILE]: { admin: pile.service, consolidation: pile.consolidation, nom: "Yuki" },
    [AUTRE]: { admin: autre.service, consolidation: autre.consolidation, nom: "Grolaf" },
  };
  return {
    deps: {
      admin: pile.service,
      consolidation: pile.consolidation,
      pourBot: (botId) => parBot[botId],
      logger,
    },
    pile,
    autre,
    inconnu: "bot-fantome",
  };
}

describe("mémoire par bot — chemins", () => {
  it("reconnaît `/api/bots/<id>/memory` et ses sous-routes", () => {
    expect(isMemoryPath("/api/bots/grolaf/memory")).toBe(true);
    expect(isMemoryPath("/api/bots/grolaf/memory/reset")).toBe(true);
    expect(isMemoryPath("/api/bots/grolaf/memory/entry/abc")).toBe(true);
    expect(isMemoryPath("/api/bots/grolaf/memory/versions/2026-01-04_0300/restore")).toBe(true);
    expect(isMemoryPath("/api/bots/grolaf/memoryfoo")).toBe(false);
    expect(isMemoryPath("/api/bots/grolaf/config")).toBe(false);
    expect(isMemoryPath("/api/memory")).toBe(true);
    expect(botDeCheminMemoire("/api/bots/grolaf/memory")).toBe("grolaf");
    expect(botDeCheminMemoire("/api/bots/grolaf/memory/reset")).toBe("grolaf");
    expect(botDeCheminMemoire("/api/memory")).toBeNull();
  });
});

describe("mémoire par bot — lecture", () => {
  it("GET /api/bots/grolaf/memory rend la mémoire DE GROLAF, jamais celle de yuki", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    h.autre.store.add({ text: SOUVENIR_AUTRE, source: "test", cat: "preference" });

    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${AUTRE}/memory`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    const body = reponse.body as {
      bot: string;
      nom: string;
      entries: number;
      archiveDir: string;
      recent: Array<{ text: string }>;
    };
    expect(body.bot).toBe(AUTRE);
    expect(body.nom).toBe("Grolaf");
    expect(body.entries).toBe(1);
    expect(body.archiveDir).toBe(join(h.autre.dir, MEMORY_ARCHIVE_DIR_NAME));
    expect(body.recent.map((e) => e.text)).toEqual([SOUVENIR_AUTRE]);
    expect(JSON.stringify(reponse.body)).not.toContain(SOUVENIR_PILE);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("GET /api/bots/<inconnu>/memory → 404 `bot_inconnu` qui NOMME le bot (jamais la pile)", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${h.inconnu}/memory`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(404);
    expect(reponse.body).toMatchObject({ error: "bot_inconnu", code: "bot_inconnu", bot: h.inconnu });
    expect((reponse.body as { message: string }).message).toContain(h.inconnu);
    expect(JSON.stringify(reponse.body)).not.toContain(SOUVENIR_PILE);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("sans paramètre de bot, GET /api/memory reste la mémoire de la pile (inchangé)", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    h.autre.store.add({ text: SOUVENIR_AUTRE, source: "test", cat: "fait" });
    const reponse = handleMemoryRequest({
      method: "GET",
      path: "/api/memory",
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    const body = reponse.body as {
      entries: number;
      archiveDir: string;
      recent: Array<{ text: string }>;
      bot?: string;
    };
    expect(body.entries).toBe(1);
    expect(body.archiveDir).toBe(join(h.pile.dir, MEMORY_ARCHIVE_DIR_NAME));
    expect(body.recent.map((e) => e.text)).toEqual([SOUVENIR_PILE]);
    // ⚠️ Aucun champ de cadrage ajouté à la réponse historique.
    expect(body.bot).toBeUndefined();
    h.pile.service.close();
    h.autre.service.close();
  });

  it("`/api/bots/<pile>/memory` se comporte comme `/api/memory` (même port)", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${PILE}/memory`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    expect((reponse.body as { entries: number }).entries).toBe(1);
    expect((reponse.body as { archiveDir: string }).archiveDir).toBe(
      join(h.pile.dir, MEMORY_ARCHIVE_DIR_NAME),
    );
    h.pile.service.close();
    h.autre.service.close();
  });
});

describe("mémoire par bot — écritures confinées au bot visé", () => {
  it("POST /api/bots/grolaf/memory/reset archive grolaf et laisse yuki INTACT", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    h.autre.store.add({ text: SOUVENIR_AUTRE, source: "test", cat: "fait" });

    const reponse = handleMemoryRequest({
      method: "POST",
      path: `/api/bots/${AUTRE}/memory/reset`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    expect(reponse.body).toMatchObject({ reset: true, archived: true, entries: 1 });
    expect((reponse.body as { archivePath: string }).archivePath.startsWith(h.autre.dir)).toBe(
      true,
    );
    expect(h.autre.store.size).toBe(0);
    // ⚠️ La mémoire de la pile n'a pas bougé d'un octet.
    expect(h.pile.store.size).toBe(1);
    expect(h.pile.store.entries[0]?.text).toBe(SOUVENIR_PILE);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("POST /api/bots/<inconnu>/memory/reset → 404 `bot_inconnu` et pile NON réinitialisée", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const reponse = handleMemoryRequest({
      method: "POST",
      path: `/api/bots/${h.inconnu}/memory/reset`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(404);
    expect(reponse.body).toMatchObject({ error: "bot_inconnu", code: "bot_inconnu" });
    expect(h.pile.store.size).toBe(1);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("DELETE /api/bots/grolaf/memory/entry/<id> ne met de côté QUE le souvenir de grolaf", () => {
    const h = harness();
    const ajoutPile = h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const ajoutAutre = h.autre.store.add({ text: SOUVENIR_AUTRE, source: "test", cat: "fait" });
    expect(ajoutPile.created).toBe(true);
    expect(ajoutAutre.created).toBe(true);
    const idAutre = ajoutAutre.entry.id;

    const reponse = handleMemoryRequest({
      method: "DELETE",
      path: `/api/bots/${AUTRE}/memory/entry/${encodeURIComponent(idAutre)}`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    expect(reponse.body).toMatchObject({ setAside: true, id: idAutre });
    expect(h.autre.store.size).toBe(0);
    // ⚠️ Le souvenir de la pile est toujours là.
    expect(h.pile.store.size).toBe(1);
    expect(h.pile.store.entries[0]?.text).toBe(SOUVENIR_PILE);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("DELETE sur un identifiant INEXISTANT du bot visé : 404, jamais l'entrée de l'autre bot", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const idPile = h.pile.store.entries[0]!.id;
    const reponse = handleMemoryRequest({
      method: "DELETE",
      path: `/api/bots/${AUTRE}/memory/entry/${encodeURIComponent(idPile)}`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(404);
    expect(h.pile.store.size).toBe(1);
    expect(h.autre.store.size).toBe(0);
    h.pile.service.close();
    h.autre.service.close();
  });
});

describe("mémoire par bot — versions et restauration", () => {
  it("GET /api/bots/grolaf/memory/versions liste les versions DE GROLAF", () => {
    const h = harness();
    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${AUTRE}/memory/versions`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    const versions = (reponse.body as { versions: Array<{ nom: string }> }).versions;
    expect(versions.map((v) => v.nom)).toEqual(["2026-02-01_0300"]);
    expect((reponse.body as { archiveDir: string }).archiveDir.startsWith(h.autre.dir)).toBe(true);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("POST /api/bots/grolaf/memory/versions/<nom>/restore restaure CHEZ GROLAF seulement", () => {
    const h = harness();
    const reponse = handleMemoryRequest({
      method: "POST",
      path: `/api/bots/${AUTRE}/memory/versions/2026-02-01_0300/restore`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    expect(reponse.body).toMatchObject({ restaure: true, nom: "2026-02-01_0300" });
    expect(h.autre.consolidation.restaurations).toEqual(["2026-02-01_0300"]);
    expect(h.pile.consolidation.restaurations).toEqual([]);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("GET /api/bots/grolaf/memory/versions/<nom>/download télécharge la version de grolaf", () => {
    const h = harness();
    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${AUTRE}/memory/versions/2026-02-01_0300/download`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(reponse.status).toBe(200);
    expect(String(reponse.body)).toContain(AUTRE);
    expect(String(reponse.body)).not.toContain(PILE);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("versions d'un bot INCONNU → 404 `bot_inconnu` (jamais les versions de la pile)", () => {
    const h = harness();
    const liste = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${h.inconnu}/memory/versions`,
      headers: {},
      body: "",
      deps: h.deps,
    });
    expect(liste.status).toBe(404);
    expect(liste.body).toMatchObject({ error: "bot_inconnu" });
    const restore = handleMemoryRequest({
      method: "POST",
      path: `/api/bots/${h.inconnu}/memory/versions/2026-01-04_0300/restore`,
      headers: WRITE_HEADERS,
      body: "",
      deps: h.deps,
    });
    expect(restore.status).toBe(404);
    expect(h.pile.consolidation.restaurations).toEqual([]);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("sans `pourBot` (deps anciennes), la route par bot refuse au lieu de retomber sur la pile", () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const deps: MemoryApiDeps = { admin: h.pile.service, logger: h.deps.logger };
    const reponse = handleMemoryRequest({
      method: "GET",
      path: `/api/bots/${AUTRE}/memory`,
      headers: {},
      body: "",
      deps,
    });
    expect(reponse.status).toBe(404);
    expect(reponse.body).toMatchObject({ error: "bot_inconnu", bot: AUTRE });
    expect(JSON.stringify(reponse.body)).not.toContain(SOUVENIR_PILE);
    h.pile.service.close();
    h.autre.service.close();
  });
});

// ─── À TRAVERS LE ROUTEUR (`createApp`) ─────────────────────────────────────
//
// ⚠️ POURQUOI CE TEST VIT ICI : `isConfigPath` (`src/gateway/routes/config.ts`)
// réclame TOUT `/api/bots/**`. Un test qui appelle `handleMemoryRequest`
// directement ne voit pas ce défaut : sans l'aiguillage de la mémoire AVANT le
// bloc `/api/config` dans `app.ts`, `/api/bots/<id>/memory` tombe en 404
// générique de l'API de configuration.

describe("mémoire par bot — atteinte à travers le routeur HTTP", () => {
  const serveurs: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    for (const serveur of serveurs.splice(0)) {
      await new Promise<void>((resolve) => {
        serveur.close(() => resolve());
        serveur.closeAllConnections?.();
      });
    }
  });

  async function demarrer(h: Harness): Promise<number> {
    const serveur = createServer(
      createApp({
        env: { version: "test" } as Env,
        report: {} as GpuReport,
        gatePassed: true,
        startedAt: Date.now(),
        volumes: [],
        memory: h.deps,
      }),
    );
    serveurs.push(serveur);
    await new Promise<void>((resolve) => serveur.listen(0, "127.0.0.1", () => resolve()));
    return (serveur.address() as AddressInfo).port;
  }

  it("GET /api/bots/grolaf/memory atteint la route mémoire (pas le 404 de /api/config)", async () => {
    const h = harness();
    h.autre.store.add({ text: SOUVENIR_AUTRE, source: "test", cat: "fait" });
    const port = await demarrer(h);
    const reponse = await fetch(`http://127.0.0.1:${port}/api/bots/${AUTRE}/memory`);
    expect(reponse.status).toBe(200);
    const body = (await reponse.json()) as { bot: string; recent: Array<{ text: string }> };
    expect(body.bot).toBe(AUTRE);
    expect(body.recent.map((e) => e.text)).toEqual([SOUVENIR_AUTRE]);
    h.pile.service.close();
    h.autre.service.close();
  });

  it("GET /api/memory (sans bot) reste servi par la même route", async () => {
    const h = harness();
    h.pile.store.add({ text: SOUVENIR_PILE, source: "test", cat: "fait" });
    const port = await demarrer(h);
    const reponse = await fetch(`http://127.0.0.1:${port}/api/memory`);
    expect(reponse.status).toBe(200);
    const body = (await reponse.json()) as { recent: Array<{ text: string }> };
    expect(body.recent.map((e) => e.text)).toEqual([SOUVENIR_PILE]);
    h.pile.service.close();
    h.autre.service.close();
  });
});

describe("mémoire par bot — ORDRE d'aiguillage dans `app.ts`", () => {
  it("la route mémoire est aiguillée AVANT `/api/config` (qui réclame tout /api/bots/**)", () => {
    const source = readFileSync(join(process.cwd(), "src", "gateway", "app.ts"), "utf8");
    const memoire = source.indexOf("if (memory && isMemoryPath(path)) {");
    const config = source.indexOf("if (config && isConfigPath(path)) {");
    expect(memoire).toBeGreaterThan(-1);
    expect(config).toBeGreaterThan(-1);
    // ⚠️ Un seul bloc mémoire : sans cet ordre, `/api/bots/<id>/memory` tomberait
    // dans le 404 générique de l'API de configuration.
    expect(memoire).toBeLessThan(config);
    expect(source.match(/if \(memory && isMemoryPath\(path\)\) \{/g)?.length).toBe(1);
  });
});
