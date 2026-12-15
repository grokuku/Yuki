import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ComfyWorkflowStore, GeneratedImagesStore } from "../../src/comfy/index.js";
import { loadEnv } from "../../src/config/env.js";
import { inspectMountPoints, mountPoints } from "../../src/config/paths.js";
import { createServer, startServer } from "../../src/gateway/server.js";
import { detectGpus } from "../../src/gpu/detect.js";
import { runGate } from "../../src/gpu/gate.js";
import { loadCompatManifest, loadProfiles } from "../../src/gpu/profiles.js";
import { createLogger } from "../../src/observability/logger.js";

const profiles = loadProfiles();
const manifest = loadCompatManifest();
const env = loadEnv({ YUKI_GPU_FIXTURE: "tests/fixtures/gpu/rtx4070-12g.txt", YUKI_LOG_LEVEL: "error" });
const logger = createLogger({ level: "error", sink: () => {}, secretValues: [] });
const detection = detectGpus({
  command: env.gpuCmd,
  fixture: env.gpuFixture,
  commandFromEnv: env.gpuCmdFromEnv,
  cwd: process.cwd(),
});
const gate = runGate(
  {
    config: { compatMode: "strict" as const, profile: null, minDriver: 580 },
    profiles,
    manifest,
    detection,
  },
  logger,
);

/**
 * Volume JETABLE des images générées : la pile de test sert AUSSI les routes
 * `/images/…` et `/api/images/…` (preuve de bout en bout, sans écriture hors de
 * `/tmp`). Aucun appel réseau : le « serveur ComfyUI » est un double.
 */
const comfyDir = mkdtempSync(join(tmpdir(), "yuki-static-ui-comfy-"));

/**
 * ⚠️ DEUX PAGES depuis le sous-lot 1b-4 (scission Instance / Bot) :
 *   - `/config` = les réglages COMMUNS (9 onglets depuis le catalogue du lot A) ;
 *   - `/bots`   = les réglages d'UN bot (8 onglets, `?b=<slug>`).
 *
 * ⚠️ GARDE MODIFIÉE (2026-11-19, LOT A « catalogue de fournisseurs et de
 * modèles ») : l'onglet « Catalogue » a été AJOUTÉ à la page Instance (9 et 7
 * onglets). ⚠️ GARDE MODIFIÉE (2026-11-14, « consignes durables ») : l'onglet
 * « Prompts » a été AJOUTÉ aux DEUX pages (8 et 7 onglets). Les comptes ci-dessous sont
 * nommés : ils ne sont pas « 7/6 » par tradition, ils disent le découpage voulu
 * par l'utilisateur (ce qu'il demande vs la mécanique du prompt).
 * Le CATALOGUE des champs a quitté `config.js` pour `config-fields.js` (module
 * pur, testable sans navigateur) : les assertions de libellé le visent là-bas.
 */
const CATALOGUE = "/ui/config-fields.js";

const server = createServer({
  env,
  report: gate.report,
  gatePassed: gate.passed,
  startedAt: Date.now(),
  volumes: inspectMountPoints(mountPoints(env)),
  images: {
    workflows: new ComfyWorkflowStore({ path: join(comfyDir, "workflows.json") }),
    images: new GeneratedImagesStore({ dir: join(comfyDir, "images") }),
    clientFor: () => ({
      systemStats: async () => ({ version: "0.3.40", devices: ["cuda:0"] }),
    }),
    logger,
  },
});

let baseUrl = "";

beforeAll(async () => {
  const address = await startServer(server, "127.0.0.1", 0);
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
  rmSync(comfyDir, { recursive: true, force: true });
});

describe("UI statique servie par le gateway", () => {
  it("GET / sert index.html avec des en-têtes sûrs", async () => {
    const response = await fetch(`${baseUrl}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await response.text();
    expect(body).toContain("<title>Yuki</title>");
    expect(body).toContain("/ui/app.js");
    // Lien vers la configuration (aller) — le retour est testé sur /config.
    expect(body).toContain('href="/config"');
  });

  it("le bandeau ne contient PLUS le raccourci « Voix » (doublon de Configuration)", async () => {
    const body = await (await fetch(`${baseUrl}/`)).text();
    // ⚠️ Périmètre = le BANDEAU (`.topbar`) : le menu téléphone « Config » a,
    // lui, une entrée « Voix (TTS) » qui mène à la même section (navigation).
    const topbar = body.slice(
      body.indexOf('<header class="topbar">'),
      body.indexOf("</header>"),
    );

    // Le raccourci redondant vers l'onglet Voix est retiré (demande utilisateur).
    expect(topbar).not.toContain('href="/config#voix"');
    expect(topbar).not.toMatch(/>\s*Voix\s*</);

    // Rien d'autre n'a disparu du bandeau : Configuration, connexion, état de
    // session, sélecteur de thème, bascule jour/nuit et contrôle MUET (volume).
    expect(body).toContain('href="/config"');
    expect(body).toContain('id="connection"');
    expect(body).toContain('id="session-state"');
    expect(body).toContain('id="theme-family"');
    expect(body).toContain('id="theme-toggle"');
    expect(body).toContain('id="tts-toggle"');
  });

  it("GET /ui/app.js et /ui/styles.css servent les assets", async () => {
    const app = await fetch(`${baseUrl}/ui/app.js`);
    expect(app.status).toBe(200);
    expect(app.headers.get("content-type")).toContain("javascript");

    const css = await fetch(`${baseUrl}/ui/styles.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
  });

  it("GET /config sert la page de configuration avec des en-têtes sûrs", async () => {
    const response = await fetch(`${baseUrl}/config`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await response.text();
    expect(body).toContain("Configuration");
    expect(body).toContain("/ui/config.js");
    // Retour explicite vers la discussion (demande utilisateur).
    expect(body).toContain("Retour à la discussion");
    expect(body).toMatch(/href="\/"[^>]*>[\s\S]*?Retour à la discussion/);
    // Bouton de redémarrage présent, sans dépendance à la politique Docker.
    expect(body).toContain('id="restart"');
    expect(body).toContain("redémarre en interne");
    expect(body).toContain("le conteneur reste en place");
  });

  it("la CSP de /config autorise ce dont la page a besoin, sans unsafe-inline", async () => {
    const response = await fetch(`${baseUrl}/config`);
    const csp = response.headers.get("content-security-policy") ?? "";
    // Aucune directive réellement utilisée par la page ne doit manquer.
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    // La page n'utilise NI script NI style inline : pas besoin d'échappatoire.
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("GET /ui/config.js et /ui/config.css servent les assets de configuration", async () => {
    const js = await fetch(`${baseUrl}/ui/config.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    // Le script sait demander le redémarrage et sondre `/health/live` au retour.
    const jsBody = await js.text();
    expect(jsBody).toContain("/api/admin/restart");
    expect(jsBody).toContain("/health/live");

    const css = await fetch(`${baseUrl}/ui/config.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
  });

  it("la page INSTANCE organise /config en 9 onglets accessibles (tablist ↔ tabpanels appariés)", async () => {
    const body = await (await fetch(`${baseUrl}/config`)).text();

    // Barre d'onglets accessible.
    expect(body).toContain('role="tablist"');
    expect(body).toMatch(/role="tablist"[^>]*aria-label="/);

    // Les 9 libellés de la page INSTANCE, dans l'ordre, portés par des role="tab".
    // ⚠️ « Catalogue » est NOUVEAU (2026-11-19, lot A) : FOURNISSEURS + MODÈLES,
    // deux listes éditées par `catalogue-llm.js` (modales).
    // ⚠️ « Prompts » est NOUVEAU (2026-11-14) : prompts par défaut + règles
    // communes + personnalité par défaut, séparés de « Modèles ».
    // ⚠️ « Conversation », « Déclencheurs », « Personnalité » et « Voix » ont
    // QUITTÉ cette page (sous-lot 1b-4) : « Conversation » a éclaté en
    // « Exécution » (délégation + fichiers), le reste vit sur `/bots`.
    const tabLabels = [...body.matchAll(/<button[^>]*role="tab"[^>]*>\s*([^<]+)/g)].map((m) => m[1].trim());
    expect(tabLabels).toEqual([
      "Modèles",
      "Catalogue",
      "Prompts",
      "Exécution",
      "Images",
      "Agents",
      "Secrets",
      "Système",
      "Maintenance",
    ]);

    // Appariement : chaque role="tab" (id + aria-controls + aria-selected +
    // tabindex) référence un role="tabpanel" qui le référence en retour
    // (aria-labelledby).
    const tabTags = [...body.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    const panelTags = [...body.matchAll(/<section[^>]*role="tabpanel"[^>]*>/g)].map((m) => m[0]);
    expect(tabTags.length).toBe(9);
    expect(panelTags.length).toBe(9);
    for (const tag of tabTags) {
      const id = tag.match(/id="([^"]+)"/)?.[1];
      const controls = tag.match(/aria-controls="([^"]+)"/)?.[1];
      expect(id, tag).toBeTruthy();
      expect(controls, tag).toBeTruthy();
      expect(tag).toContain('aria-selected=');
      expect(tag).toMatch(/tabindex="(-1|0)"/);
      const panel = panelTags.find((p) => p.includes(`id="${controls}"`));
      expect(panel, `panneau ${controls}`).toBeTruthy();
      expect(panel).toContain(`aria-labelledby="${id}"`);
      expect(panel).toContain('tabindex="0"');
    }

    // Rendu EAGER : les conteneurs de groupes des onglets existent dans le
    // markup (les lignes sont construites côté JS au chargement). Le panneau
    // Agents monte son composant dans `agents-root`.
    // ⚠️ GARDE MODIFIÉE : `voices-root` vit dans `bots.html` (onglet « Voix » de
    // la page du bot) ; `personality-root`, lui, est REVENU ici — le fichier
    // PARTAGÉ `personality.md` et les RÈGLES STRICTES `rules.md` sont des
    // réglages d'INSTANCE (onglet « Modèles » de `/config`).
    for (const id of ["group-modeles", "group-prompts", "group-execution", "group-images", "images-root", "group-systeme", "agents-root", "secrets-root", "tts-assistant-root", "personality-root"]) {
      expect(body).toContain(`id="${id}"`);
    }
    // La page Instance ne porte AUCUN avatar éditable : l'avatar est PAR BOT.
    expect(body).not.toContain("Changer l'avatar");

    // Un SEUL enregistrement global, dans une barre persistante (sticky), avec
    // un indicateur « modifications non enregistrées ».
    expect(body.match(/id="save"/g)?.length).toBe(1);
    expect(body).toContain("config-actions--sticky");
    expect(body).toContain('id="save-dirty"');
    expect(body).toContain("Modifications non enregistrées");

    // Les ids historiques restent présents (tests/E2E s'y appuient).
    for (const id of ["groups", "applied", "restart", "availability", "global-error"]) {
      expect(body).toContain(`id="${id}"`);
    }

    // CSP : toujours aucun style inline dans le markup des onglets.
    expect(body).not.toMatch(/\sstyle=/);
  });

  it("la page BOT (/bots) est servie avec les mêmes gardes et 8 onglets", async () => {
    const response = await fetch(`${baseUrl}/bots`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await response.text();

    // ⚠️ La page se DÉCLARE comme page de bot : c'est ce que lit `config.js`
    // pour choisir ses onglets, ses groupes et sa route d'écriture.
    expect(body).toContain('data-config-page="bot"');
    expect(body).toContain("/ui/config.js");

    // Les 8 libellés de la page BOT, dans l'ordre.
    // ⚠️ « Prompts » est NOUVEAU (2026-11-14) : la mécanique du prompt est
    // SÉPARÉE de ce que l'utilisateur demande (personnalité, consignes, faits).
    // ⚠️ « MCP » est NOUVEAU (2026-12-15, lot 2) : serveurs MCP d'un bot et leur
    // jeton de coffre (`mcp-bot.js`).
    const tabLabels = [...body.matchAll(/<button[^>]*role="tab"[^>]*>\s*([^<]+)/g)].map((m) => m[1].trim());
    expect(tabLabels).toEqual([
      "Général",
      "Personnalité",
      "Prompts",
      "Voix",
      "Mémoire",
      "Plateformes",
      "Déclencheurs",
      "MCP",
    ]);
    expect([...body.matchAll(/role="tab"/g)].length).toBe(8);
    expect([...body.matchAll(/role="tabpanel"/g)].length).toBe(8);

    // Sélecteur de bot : plus de `<select>` (lot 37, la barre du haut choisit) ;
    // le nom du bot édité et le bouton d'ajout restent.
    expect(body).toContain('id="bot-courant-nom"');
    expect(body).toContain('id="bot-add"');
    // Les composants autonomes qui lisent le bot ACTIF sont montés ici.
    // ⚠️ GARDE MODIFIÉE : `personality-root` a QUITTÉ cette page (réglage
    // d'INSTANCE, il vit dans `config.html`). L'onglet « Personnalité » d'un bot
    // ne porte QUE le conteneur de champs `group-personnalite` : il est donc
    // identique pour TOUS les bots.
    for (const id of ["bot-general-root", "voices-root", "chat-root", "sources-root", "mcp-root"]) {
      expect(body, id).toContain(`id="${id}"`);
    }
    expect(body).not.toContain('id="personality-root"');
    // Aucun panneau `personality.md` / `rules.md` sur la page d'un bot.
    expect(body).not.toContain("Règles strictes");
    // Conteneurs des groupes (rendu EAGER).
    for (const id of [
      "group-general",
      "group-personnalite",
      "consignes-root",
      "group-prompts",
      "group-voix",
      "group-memoire",
    ]) {
      expect(body, id).toContain(`id="${id}"`);
    }
    // Un SEUL enregistrement global, la même barre persistante.
    expect(body.match(/id="save"/g)?.length).toBe(1);
    expect(body).toContain('id="save-dirty"');
    // CSP : aucun style inline.
    expect(body).not.toMatch(/\sstyle=/);

    // La page Instance reste servie et garde son marqueur.
    const instance = await (await fetch(`${baseUrl}/config`)).text();
    expect(instance).toContain('data-config-page="instance"');
  });

  it("l'administration des bots est servie avec les mêmes gardes (lot 35e)", async () => {
    const js = await fetch(`${baseUrl}/ui/bots-admin.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    const source = await js.text();

    // ⚠️ Les gardes CSP/`innerHTML`/`.style.` s'appliquent à TOUT nouveau
    // fichier d'interface, pas seulement aux deux pages historiques.
    expect(source).not.toContain("innerHTML");
    expect(source).not.toContain("window.confirm(");
    expect(source).not.toContain(".style.");
    expect(source).not.toContain('setAttribute("style"');

    // Création et suppression passent par les routes d'administration, avec
    // l'en-tête d'écriture exigé par le serveur.
    expect(source).toContain('fetch("/api/bots"');
    expect(source).toContain('method: "DELETE"');
    expect(source).toContain('"x-yuki-config": "1"');
    // ⚠️ Confirmation FORTE : la case à cocher ACTIVE le bouton destructeur.
    expect(source).toContain(".holaf-modal-btn-danger");
    expect(source).toContain("bouton.disabled = laCase.checked !== true");
  });

  it("HEAD / répond sans corps", async () => {
    const response = await fetch(`${baseUrl}/`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("refuse la traversée de répertoire", async () => {
    // `%2e%2e` n'est pas normalisé par URL : la route doit refuser.
    const response = await fetch(`${baseUrl}/ui/%2e%2e/%2e%2e/package.json`);
    expect(response.status).toBe(404);
  });

  it("rejette les méthodes non GET/HEAD", async () => {
    const response = await fetch(`${baseUrl}/`, { method: "POST" });
    expect(response.status).toBe(405);
  });
});

describe("Thème à deux axes (famille × mode) — assets et markup", () => {
  it("sert /ui/themes.css, /ui/theme.js et les briques vendorisées, CSP inchangée", async () => {
    for (const path of [
      "/ui/themes.css",
      "/ui/theme.js",
      "/ui/themes-data.js",
      "/ui/holaf-tokens-boot.js",
      "/ui/vendor/holaf/holaf-modal.css",
      "/ui/vendor/holaf/holaf-tokens.js",
      "/ui/vendor/holaf/holaf-icons.js",
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toContain(path.endsWith(".css") ? "text/css" : "javascript");
      // La CSP des assets statiques est identique à celle des pages.
      expect(response.headers.get("content-security-policy"), path).toContain("style-src 'self'");
      expect(response.headers.get("content-security-policy"), path).not.toContain("unsafe-inline");
    }
  });

  it("pose le thème par défaut en dur dans le markup des deux pages (anti-flash)", async () => {
    for (const path of ["/", "/config"]) {
      const body = await (await fetch(`${baseUrl}${path}`)).text();
      // Premier paint correct sans script inline (CSP script-src 'self') :
      // data-theme est écrit dans la balise <html> elle-même.
      expect(body, path).toMatch(/<html lang="fr" data-theme="neutre-dark">/);
    }
  });

  it("propose les 6 familles, sans option « Système », sur les deux pages", async () => {
    for (const path of ["/", "/config"]) {
      const body = await (await fetch(`${baseUrl}${path}`)).text();
      // Le select devient le sélecteur de FAMILLE (id + name explicites).
      expect(body, path).toContain('id="theme-family" name="theme-family"');
      // 6 familles V2 ; libellés FR IDENTIQUES aux identifiants (le piège
      // historique `slate`/« Ardoise » ne doit pas se reproduire).
      for (const [slug, label] of [
        ["corail", "Corail"],
        ["ambre", "Ambre"],
        ["emeraude", "Émeraude"],
        ["turquoise", "Turquoise"],
        ["amethyste", "Améthyste"],
        ["neutre", "Neutre"],
      ]) {
        expect(body, path).toContain(`<option value="${slug}">${label}</option>`);
      }
      // Plus de mode « Système » DANS LE SÉLECTEUR DE THÈME — le mot est
      // désormais un ONGLET légitime de /config : on isole le <select>.
      const familySelect = body.match(/<select[^>]*id="theme-family"[\s\S]*?<\/select>/)?.[0] ?? "";
      expect(familySelect, path).not.toContain("Système");
      expect(body, path).not.toContain('id="theme-select"');
      // Le bouton garde son id et expose son état de bascule.
      expect(body, path).toContain('id="theme-toggle"');
      expect(body, path).toMatch(/id="theme-toggle"[^>]*aria-pressed="true"/);
    }
  });

  it("themes.css décrit exactement les 12 presets <famille>-<mode>", async () => {
    const css = await (await fetch(`${baseUrl}/ui/themes.css`)).text();
    const names = [
      "corail-light", "corail-dark",
      "ambre-light", "ambre-dark",
      "emeraude-light", "emeraude-dark",
      "turquoise-light", "turquoise-dark",
      "amethyste-light", "amethyste-dark",
      "neutre-light", "neutre-dark",
    ];
    for (const name of names) {
      expect(css).toContain(`:root[data-theme="${name}"]`);
    }
    // Plus aucun nom de l'ancien modèle (V1) comme sélecteur : ni les 5
    // anciennes familles, ni les alias courts plats.
    for (const legacy of ["dark", "light", "midnight", "slate", "indigo", "emerald", "amber"]) {
      expect(css).not.toContain(`:root[data-theme="${legacy}"]`);
    }
    // Le mode « système » n'existe plus : aucun @media prefers-color-scheme.
    expect(css).not.toContain("prefers-color-scheme");
    // Chaque preset pose son color-scheme (contrôles natifs cohérents).
    expect(css.match(/color-scheme: (light|dark);/g)?.length).toBe(12);

    // DOCTRINE « alias + repli » : chaque variable de Yuki POINTE sur un token
    // --holaf-* posé au runtime par la brique, avec la valeur d'avant en 2e
    // argument de var() (repli → apparence identique si la brique manque).
    // Les 4 paliers de profondeur sont explicitement aliasés (règle V2).
    for (const [cssVar, token] of [
      ["--bg", "--holaf-surface"],
      ["--panel", "--holaf-surface"],
      ["--panel-2", "--holaf-surface-elev"],
      ["--panel-3", "--holaf-surface-raised"],
      ["--panel-hover", "--holaf-surface-hover"],
      ["--border", "--holaf-border"],
      ["--text", "--holaf-text"],
      ["--muted", "--holaf-text-muted"],
      ["--accent", "--holaf-accent"],
      ["--accent-text", "--holaf-accent-text"],
      ["--danger", "--holaf-danger"],
      ["--user", "--holaf-user"],
      ["--assistant", "--holaf-assistant"],
      ["--ok", "--holaf-ok"],
    ]) {
      expect(css, `${cssVar} → ${token}`).toContain(`${cssVar}: var(${token}, `);
    }
  });

  it("theme.js charge la brique `tokens` au runtime et migre les anciennes valeurs", async () => {
    const js = await (await fetch(`${baseUrl}/ui/theme.js`)).text();
    // Suppression du suivi système.
    expect(js).not.toContain("matchMedia");
    expect(js).not.toContain("prefers-color-scheme");
    // Même clé de stockage + migration silencieuse des anciens noms plats.
    expect(js).toContain('"yuki-theme"');
    // Migration portée par la brique V2 (table exportée) avec repli statique.
    expect(js).toContain("HolafTokens.MIGRATIONS");
    expect(js).toContain('["dark", "amethyste-dark"]');
    expect(js).toContain('["light", "amethyste-light"]');
    expect(js).toContain('["midnight", "amethyste-dark"]');
    expect(js).toContain('["slate", "neutre-dark"]');
    expect(js).toContain('["indigo-dark", "amethyste-dark"]');
    expect(js).toContain('["emerald-light", "emeraude-light"]');
    // Le défaut est aligné sur le markup.
    expect(js).toContain('DEFAULT_PRESET = "neutre-dark"');
    // Les 6 familles V2 (libellés = identifiants côté markup).
    expect(js).toContain('["corail", "ambre", "emeraude", "turquoise", "amethyste", "neutre"]');

    // Source unique runtime : import PAR EFFET DE BORDÉ de la brique `tokens`
    // (0.3.0 n'a AUCUN export ESM nommé — un import nommé échouerait).
    expect(js).toContain("./vendor/holaf/holaf-tokens.js");
    expect(js).not.toContain("import { HolafTokens }");
    // Packs hôte Yuki + dérivés générés (user / assistant / ok).
    expect(js).toContain("registerPreset");
    expect(js).toContain("themes-data.js");
    // Marqueur <style> de la brique neutralisé AVANT son chargement (CSP).
    expect(js).toContain("./holaf-tokens-boot.js");
    // Icônes du bouton de mode rendues par la brique `icons`.
    expect(js).toContain("./vendor/holaf/holaf-icons.js");
    expect(js).toContain("HolafIcons.render");
  });

  it("la copie vendorisée des briques `tokens`, `icons` et `modal` est bien la version pinnée", async () => {
    const manifest = await (await fetch(`${baseUrl}/ui/vendor/holaf/holaf-manifest.json`)).json();
    // Manifeste COMPLET : chaque brique copiée dans `public/ui/vendor/holaf/` y est
    // pinnée (une copie sans version serait une brique qu'on ne saurait plus mettre
    // à jour).
    expect(manifest).toEqual({
      fetch: "0.2.0",
      modal: "0.7.0",
      tokens: "0.6.0",
      icons: "0.1.6",
      toolchip: "0.2.0",
      error: "0.1.0",
    });
    const css = await (await fetch(`${baseUrl}/ui/vendor/holaf/holaf-modal.css`)).text();
    // Le CSS externe de la brique (extrait de getCss()) est bien servi.
    expect(css).toContain(".holaf-modal-overlay");
    // La brique `tokens` est classic-compatible (aucun export nommé).
    const tokens = await (await fetch(`${baseUrl}/ui/vendor/holaf/holaf-tokens.js`)).text();
    expect(tokens).toContain("HolafTokens");
    // La brique `icons` expose bien son API (export nommé + global).
    const icons = await (await fetch(`${baseUrl}/ui/vendor/holaf/holaf-icons.js`)).text();
    expect(icons).toContain("export { HolafIcons }");
  });
});

describe("UI TTS (Lot C) — assets, contrôle topbar et panneau des voix", () => {
  it("sert les modules ES audio/voix", async () => {
    for (const path of [
      "/ui/tts-frames.js",
      "/ui/tts-player.js",
      "/ui/tts-preference.js",
      "/ui/voices-panel.js",
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toContain("javascript");
      expect(response.headers.get("content-security-policy"), path).not.toContain(
        "unsafe-inline",
      );
    }
  });

  it("pose le contrôle voix dans la topbar (aria pressé, aucun style inline)", async () => {
    const body = await (await fetch(`${baseUrl}/`)).text();
    expect(body).toContain('id="tts-toggle"');
    expect(body).toMatch(/id="tts-toggle"[^>]*aria-pressed=/);
    expect(body).toContain('id="tts-status"');
    // CSP : pas de balise <audio> ni de style inline dans le markup.
    expect(body).not.toMatch(/<audio\b/);
    expect(body).not.toMatch(/\sstyle=/);
  });

  it("app.js reçoit les trames binaires et les décode (binaryType arraybuffer)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/app.js`)).text();
    expect(js).toContain('socket.binaryType = "arraybuffer"');
    expect(js).toContain("decodeTtsFrame");
    expect(js).toContain("createTtsPlayer");
    // Aucune balise audio (la lecture passe par Web Audio).
    expect(js).not.toMatch(/new Audio\(|<audio/);
  });

  it("monte le panneau des voix sur la page du BOT (racine + appel /api/voices)", async () => {
    // ⚠️ La voix est un réglage PAR BOT : depuis le sous-lot 1b-4 elle a quitté
    // `/config` pour l'onglet « Voix » de `/bots`.
    const body = await (await fetch(`${baseUrl}/bots`)).text();
    expect(body).toContain('id="voices-root"');
    expect(body).toContain('id="panel-voix"');
    const instance = await (await fetch(`${baseUrl}/config`)).text();
    expect(instance).not.toContain('id="voices-root"');
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).toContain("initVoicesPanel");
    const panel = await (await fetch(`${baseUrl}/ui/voices-panel.js`)).text();
    expect(panel).toContain("/api/voices");
    expect(panel).toContain("/api/voices/clone");
    // Aucune `window.confirm` : confirmations par HolafModal.
    expect(panel).not.toContain("window.confirm");
  });
});

describe("Assistant de mise en route du TTS (Lot 8)", () => {
  it("sert les assets de l'assistant et les référence depuis /config", async () => {
    const js = await fetch(`${baseUrl}/ui/tts-assistant.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(js.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    const css = await fetch(`${baseUrl}/ui/tts-assistant.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    const body = await (await fetch(`${baseUrl}/config`)).text();
    // Conteneur de montage (composant autonome monté par id) + feuille de style.
    // ⚠️ Les zones ① (état) et ⑤ (moteur) de l'assistant restent sur la page
    // INSTANCE (onglet Système) : le MOTEUR est commun ; la VOIX est par bot.
    expect(body).toContain('id="tts-assistant-root"');
    expect(body).toContain('id="tts-engine-root"');
    expect(body).toContain("/ui/tts-assistant.css");
    expect(body).toContain('id="panel-systeme"');
    // La bibliothèque des voix, elle, est sur la page du bot.
    const bots = await (await fetch(`${baseUrl}/bots`)).text();
    expect(bots).toContain('id="voices-root"');
    expect(bots).toContain('id="panel-voix"');
    // CSP : toujours aucun style inline dans le markup.
    expect(body).not.toMatch(/\sstyle=/);
  });

  it("config.js monte l'assistant (id) et lui délègue le redémarrage existant", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).toContain("initTtsAssistant");
    expect(js).toContain('getElementById("tts-assistant-root")');
    // Le redémarrage reste centralisé côté config.js (logique existante).
    expect(js).toContain("requestGatewayRestart");
  });

  it("l'assistant ne parle au moteur QUE via les routes du gateway", async () => {
    const js = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    for (const route of [
      "/api/tts/status",
      "/api/tts/models",
      "/api/tts/test",
      "/api/tts/engine-config",
      "/api/tts/engine-config/revert",
      "/api/tts/capabilities",
    ]) {
      expect(js).toContain(route);
    }
    // L'activation de la voix (`tts.enabled`) n'est PLUS un `PUT` propre de
    // l'assistant : elle passe par l'enregistrement GLOBAL de `config.js`
    // (chemin d'écriture UNIQUE, plus de redémarrage silencieux déclenché ici).
    expect(js).not.toContain('put("/api/config"');
    // Aucun accès direct au moteur (port 8081) ni au socket Docker.
    expect(js).not.toContain("8081");
    expect(js).not.toContain("docker.sock");
    // Aucune `window.confirm` (HolafModal) ni `innerHTML` (XSS/CSP).
    expect(js).not.toContain("window.confirm");
    expect(js).not.toContain("innerHTML");
    // La lecture audio reste Web Audio (jamais de balise <audio> créée).
    expect(js).not.toContain("new Audio(");
    expect(js).not.toMatch(/createElement\(["']audio/);
  });
});

describe("Onglet Voix simplifié — structure, doublons et place réservée (refonte UX)", () => {
  it("regroupe les champs techniques dans un repli `config-advanced` distinct (zone ④)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    // Repli « Avancé » avec une classe DISTINCTE de `tts-details`.
    expect(js).toContain("config-advanced");
    expect(js).toContain('text: "Avancé"');
    expect(js).not.toContain('class: "tts-details"');
    // Titre de la zone ③ (déclaré dans le CATALOGUE, pas dans le rendu).
    expect(champs).toContain("Réglages de la voix");
    // Les libellés validés (les mots-clés des sélecteurs E2E restent présents).
    for (const label of [
      "Activer la voix",
      "Moteur de synthèse",
      "Débit de parole (%)",
      "Délai maximal de synthèse (ms)",
      "Préchargement (phrases d'avance)",
      "Découpe — longueur",
      "Contrôle de guidage (CFG)",
      "Adresse du moteur (avancé)",
    ]) {
      expect(champs, label).toContain(label);
    }
  });

  it("`tts.voice` n'est plus un champ texte (le select de la bibliothèque est l'unique contrôle)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).not.toContain("Voix (identifiant du registre)");
    // Le libellé reste connu pour les messages (pastille/erreurs) — dans le
    // CATALOGUE, qui a quitté `config.js` au sous-lot 1b-4.
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    expect(champs).toContain('LABELS.set("tts.voice"');
    // Le panneau des voix reste l'unique écrivain immédiat de `tts.voice`.
    const panel = await (await fetch(`${baseUrl}/ui/voices-panel.js`)).text();
    expect(panel).toContain('body: { "tts.voice": id ?? "" }');
  });

  it("le bandeau « Activer la voix » passe par l'enregistrement global (aucun PUT propre)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).toContain("enableVoiceShortcut");
    expect(js).toContain("requestEnableVoice: enableVoiceShortcut");
    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    expect(assistant).not.toContain('put("/api/config"');
    // Plus de redémarrage silencieux déclenché par l'assistant.
    expect(assistant).not.toContain("requestRestart");
  });

  it("livre l'UI de téléchargement dans la zone technique repliée (zone ⑤)", async () => {
    const body = await (await fetch(`${baseUrl}/config`)).text();
    expect(body).toContain('id="tts-engine-root"');
    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    expect(assistant).toContain('id: "tts-downloads-root"');
    expect(assistant).toContain('text: "Moteur TTS et modèles"');
    // UI LIVRÉE (Lot 9, étape 3) : catalogue + téléchargement + déclaration,
    // montés dans le conteneur réservé à cet effet.
    expect(assistant).toContain('/api/tts/catalog');
    expect(assistant).toContain('/api/tts/downloads');
    expect(assistant).toContain('class: "tts-dl__catalog"');
    expect(assistant).toContain('"Déclarer ce modèle"');
    // Route d'annulation : `/api/tts/downloads/{id}/cancel`.
    expect(assistant).toContain("/cancel");
  });

  it("l'UI de téléchargement n'ajoute aucun style inline ni `innerHTML` (CSP stricte)", async () => {
    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    expect(assistant).toContain('class: "tts-dl__progress-bar"');
    // Barre de progression NATIVE (role=progressbar implicite via <progress>),
    // sans jamais poser de `style` : la largeur vient de `value`/`max`.
    expect(assistant).toContain('h("progress"');
    expect(assistant).not.toContain(".style.");
    expect(assistant).not.toContain('setAttribute("style"');
    expect(assistant).not.toContain("innerHTML");
    expect(assistant).not.toContain("window.confirm");
    // Les classes de l'UI sont bien servies par la feuille dédiée.
    const css = await (await fetch(`${baseUrl}/ui/tts-assistant.css`)).text();
    for (const cls of [
      ".tts-dl__catalog",
      ".tts-dl__item",
      ".tts-dl__state--ok",
      ".tts-dl__progress-bar",
      ".tts-dl__excluded-details",
    ]) {
      expect(css, cls).toContain(cls);
    }
  });

  it("l'UI de téléchargement n'emploie QUE les routes du gateway, jamais le moteur", async () => {
    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    for (const route of ["/api/tts/catalog", "/api/tts/downloads"]) {
      expect(assistant, route).toContain(route);
    }
    // Aucun accès direct au moteur, aucune URL Hugging Face (source fermée).
    expect(assistant).not.toContain("8081");
    expect(assistant).not.toContain("huggingface.co");
  });

  it("généralise « Réinitialiser au défaut » et affiche la valeur par défaut", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    expect(js).toContain("FIELD_DEFAULTS");
    expect(champs).toContain("FIELD_DEFAULTS");
    expect(js).toContain('text: "Réinitialiser au défaut"');
    expect(js).toContain("Valeur par défaut :");
    expect(js).toContain("surcharge le défaut :");
    // Généralisé à TOUS les groupes (plus seulement les textarea).
    expect(js).toContain("function resetField(");
    // Le miroir des défauts a suivi le catalogue (`config-fields.js`).
    expect(champs).toContain('"gpu.minDriver": 580');
    expect(champs).toContain('"tts.speed": 100');
  });
});

describe("Configuration du moteur — éditeur structuré (Lot 9)", () => {
  it("sert la logique pure et l'importe depuis l'assistant", async () => {
    const patch = await fetch(`${baseUrl}/ui/engine-config-patch.js`);
    expect(patch.status).toBe(200);
    expect(patch.headers.get("content-type")).toContain("javascript");
    expect(patch.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    expect(assistant).toContain('from "./engine-config-patch.js"');
    // Le navigateur n'envoie JAMAIS le fichier complet : on envoie un patch.
    expect(assistant).toContain("buildEnginePatch");
    expect(assistant).toContain('fetchApi.put("/api/tts/engine-config"');
  });

  it("le bloc manuel est exact : le dépôt du fichier n'est plus requis pour le catalogue", async () => {
    const js = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    expect(js).not.toContain("Deux actions ne peuvent PAS");
    expect(js).not.toContain("LECTURE SEULE pour le conteneur");
    // Le téléchargement est LIVRÉ : le bloc ne dit plus « pas encore livré »
    // ni « étape suivante » pour les variantes du catalogue, et il distingue
    // explicitement ce qui reste vrai (moteurs HORS catalogue).
    expect(js).not.toMatch(/n'est PAS encore livré/);
    expect(js).not.toMatch(/étape suivante/);
    expect(js).toContain("Seulement pour un moteur HORS catalogue");
    expect(js).toContain("n'est PLUS nécessaire pour les variantes du catalogue");
    expect(js).toContain("Annuler la dernière modification");
    expect(js).toContain("Configuration du moteur");
  });

  it("aucun style inline dans l'assistant enrichi (CSP stricte)", async () => {
    const css = await (await fetch(`${baseUrl}/ui/tts-assistant.css`)).text();
    // Les classes du nouvel éditeur sont bien servies par la feuille dédiée.
    for (const cls of [
      ".tts-engine-config__input",
      ".tts-engine-config__model",
      ".tts-engine-config__badge--warn",
    ]) {
      expect(css).toContain(cls);
    }
    const assistant = await (await fetch(`${baseUrl}/ui/tts-assistant.js`)).text();
    // Aucun style inline posé depuis le JS (le seul CSS vit dans la feuille servie).
    expect(assistant).not.toContain(".style.");
    expect(assistant).not.toContain('setAttribute("style"');
  });

  it("traite le refus 409 du redémarrage (téléchargement en cours) comme une information", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    // Le refus n'est PAS présenté comme une panne : la logique pure décide.
    expect(js).toContain("presentRestartRefusal");
    expect(js).toContain("requestActivateEngine: activateEngineShortcut");
    const patch = await (await fetch(`${baseUrl}/ui/config-patch.js`)).text();
    expect(patch).toContain("download_in_progress");
    expect(patch).toContain("presentRestartRefusal");
  });
});

describe("Icônes SVG colorables (currentColor / --icon-color)", () => {
  it("les 5 icônes sont rendues par la brique `icons` (via theme.js), monochromes", async () => {
    // Soleil/lune (bouton de mode), haut-parleur/barré (contrôle voix) et
    // flèche retour (/config) : TOUTES rendues par la brique holaf-lib `icons`
    // via `theme.js` — même pipeline monochrome que le reste
    // (`stroke="currentColor"`, classes `.icon` / `.icon--<nom>`, coloration
    // par `--icon-color`, CSP : aucun style inline). Le markup ne contient
    // plus AUCUN SVG inline : la brique fournit désormais les 5 tracés.
    const js = await (await fetch(`${baseUrl}/ui/theme.js`)).text();
    for (const name of ["sun", "moon", "volume", "volume-off", "arrow-left"]) {
      expect(js, name).toContain(`HolafIcons.render("${name}"`);
    }
    for (const cls of [
      "icon icon--sun",
      "icon icon--moon",
      "icon icon--volume",
      "icon icon--volume-off",
      "icon icon--arrow-left",
    ]) {
      expect(js, cls).toContain(`class: "${cls}"`);
    }
    const iconsBrick = await (await fetch(`${baseUrl}/ui/vendor/holaf/holaf-icons.js`)).text();
    expect(iconsBrick).toContain('stroke="currentColor"');

    // Le markup des deux pages est vidé de ses SVG inline : aucun `fill` en
    // dur, aucun style inline (CSP). Les emplacements de rendu subsistent.
    for (const path of ["/", "/config"]) {
      const html = await (await fetch(`${baseUrl}${path}`)).text();
      expect(html, path).not.toContain("<svg");
      expect(html, path).not.toMatch(/fill="#fff/i);
      expect(html, path).not.toMatch(/fill="white"/i);
      expect(html, path).not.toMatch(/\sstyle=/);
    }
    // Points d'ancrage remplis par `renderBrickIcons()` (theme.js).
    expect(await (await fetch(`${baseUrl}/`)).text()).toContain('id="tts-toggle"');
    expect(await (await fetch(`${baseUrl}/config`)).text()).toContain('class="nav-back__icon"');
  });

  it("styles.css définit le socle `.icon` et la variable `--icon-color` héritée", async () => {
    const css = await (await fetch(`${baseUrl}/ui/styles.css`)).text();
    expect(css).toContain(".icon {");
    expect(css).toContain("var(--icon-color, currentColor)");
    expect(css).toContain("stroke: currentColor");
    // Le mode (data-theme="<fam>-<mode>") sélectionne soleil/lune sans JS.
    expect(css).toContain(':root[data-theme$="-light"] #theme-toggle .icon--sun');
    // Les classes d'état posées par app.js sélectionnent haut-parleur/barré.
    expect(css).toContain("#tts-toggle.tts-toggle--off .icon--volume-off");
  });

  it("config.css colore l'icône du lien retour PAR ÉLÉMENT (`--icon-color`)", async () => {
    const css = await (await fetch(`${baseUrl}/ui/config.css`)).text();
    expect(css).toContain("--icon-color: var(--accent)");
    // L'emplacement de la flèche reste une boîte flex neutre (rendue par theme.js) :
    // la flèche n'est plus un SVG inline du markup.
    expect(css).toContain(".nav-back__icon {");
  });
});

describe("Instruction de voix visible dans /config (volet 1 — chat oral)", () => {
  it("config.js affiche le bloc LECTURE SEULE dans le groupe des prompts", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    // Rendu du bloc + alimentation par le serveur (texte réellement injecté).
    expect(js).toContain("renderVoiceInstruction");
    expect(js).toContain("voiceInstruction");
    expect(js).toContain("config-voice-instruction__text");
    // Placé dans le groupe des prompts. ⚠️ GARDE MODIFIÉE (2026-11-14,
    // « consignes durables ») : le groupe a été SCINDÉ — l'instruction vocale
    // suit les prompts système, dans le groupe `prompts-systeme`, rendu sur
    // l'onglet « Prompts » des DEUX pages (mécanique du prompt).
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    expect(champs).toContain('id: "prompts-systeme"');
    expect(champs).toContain('tabs: { instance: "prompts", bot: "prompts" }');
    // Explicitement conditionné à la voix active.
    expect(js).toContain("tts.enabled = on");
  });

  it("aucun style inline dans le nouveau bloc (CSP stricte)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).not.toContain(".style.");
    expect(js).not.toContain('setAttribute("style"');
    const css = await (await fetch(`${baseUrl}/ui/config.css`)).text();
    for (const cls of [".config-voice-instruction", ".config-voice-instruction__text"]) {
      expect(css, cls).toContain(cls);
    }
  });

  it("l'instruction vient du serveur (aucune copie UI divergente)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    expect(js).toContain("body.voiceInstruction");
  });
});

describe("Rendu markdown du chat (volet 3) — assets et anti-injection", () => {
  it("sert /ui/markdown.js et app.js l'importe (CSP inchangée)", async () => {
    const response = await fetch(`${baseUrl}/ui/markdown.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("content-security-policy")).toContain("style-src 'self'");
    expect(response.headers.get("content-security-policy")).not.toContain("unsafe-inline");

    const app = await (await fetch(`${baseUrl}/ui/app.js`)).text();
    expect(app).toContain('from "./markdown.js"');
    expect(app).toContain("createMarkdownRenderer");
  });

  it("le module de rendu ne construit que des nœuds (jamais d'innerHTML)", async () => {
    const source = await (await fetch(`${baseUrl}/ui/markdown.js`)).text();
    expect(source).not.toContain(".innerHTML");
    expect(source).toContain("createElement");
    // La convention muette est mirorée depuis la source serveur (étiquette).
    expect(source).toContain("MUTE_BLOCK_LABELS");
  });

  it("styles.css porte les classes markdown (couleurs via variables de thème)", async () => {
    const css = await (await fetch(`${baseUrl}/ui/styles.css`)).text();
    for (const cls of [
      ".message__body.markdown",
      ".md-code-block",
      ".md-mute-badge",
      ".md-table",
      ".md-tail",
    ]) {
      expect(css, cls).toContain(cls);
    }
  });
});

describe("Panneau Personnalité — section « Vie antérieure » (édition de l'archive)", () => {
  it("le panneau édite l'archive via son API et rappelle qu'elle n'est jamais fusionnée", async () => {
    const panel = await (await fetch(`${baseUrl}/ui/personality-panel.js`)).text();
    // Section DISTINCTE + rappel visible de ce qu'est l'archive.
    expect(panel).toContain("renderHeritageSection");
    expect(panel).toContain("Vie antérieure");
    expect(panel).toContain("JAMAIS fusionnée");
    expect(panel).toContain("vie antérieure — ne pas fusionner");
    // Édition / ajout / suppression par l'API d'administration (jamais le moteur).
    expect(panel).toContain("/api/self/heritage");
    expect(panel).toContain("/api/self/heritage/entry");
    expect(panel).toContain("HolafModal.confirm");
    // Le bloc mémoire existant est préservé (non-régression).
    expect(panel).toContain("renderMemoryBlock");
  });

  it("pas de style inline, pas de window.confirm, pas d'innerHTML (CSP stricte)", async () => {
    const panel = await (await fetch(`${baseUrl}/ui/personality-panel.js`)).text();
    // Aucun APPEL à window.confirm ni innerHTML (les commentaires peuvent
    // nommer la règle « jamais window.confirm »).
    expect(panel).not.toContain("window.confirm(");
    expect(panel).not.toContain("innerHTML");
    expect(panel).not.toContain(".style.");
    expect(panel).not.toContain('setAttribute("style"');
    const css = await (await fetch(`${baseUrl}/ui/config.css`)).text();
    for (const cls of [
      ".personality-heritage",
      ".personality-heritage__list",
      ".personality-heritage__editor",
      ".personality-heritage__item",
    ]) {
      expect(css, cls).toContain(cls);
    }
  });
});

describe("Panneau Personnalité — section « Règles communes » (éditées par l'utilisateur)", () => {
  it("le panneau édite les règles via leur API dédiée et dit que Yuki ne peut pas les modifier", async () => {
    const panel = await (await fetch(`${baseUrl}/ui/personality-panel.js`)).text();
    // Section DISTINCTE dans le même panneau (aucun nouvel onglet).
    expect(panel).toContain("renderRulesSection");
    // ⚠️ GARDE MODIFIÉE (2026-11-14) : le fichier garde son nom (`rules.md`) mais
    // l'interface l'appelle « Règles communes » — le nom le plus compréhensible
    // pour un humain, avec le sous-titre exact qui dit sur quoi elles priment.
    expect(panel).toContain("Règles communes");
    expect(panel).not.toContain("Règles strictes");
    expect(panel).toContain(
      'S\'appliquent à ",\n  "tous",\n  " les bots et ",\n  "priment",\n  " sur la personnalité et sur les consignes du bot."',
    );
    // Écriture par l'API gardée des règles (+ historique + retour arrière).
    expect(panel).toContain("/api/self/rules");
    expect(panel).toContain("/api/self/rules/revert");
    // Libellé explicite : Yuki ne peut PAS les modifier.
    expect(panel).toContain("NE PEUT PAS les modifier");
    // Non-régression : l'éditeur de personnalité et le reset mémoire restent là.
    expect(panel).toContain("renderMemoryBlock");
    expect(panel).toContain("/api/self/personality");
  });

  it("pas de style inline, pas de window.confirm, pas d'innerHTML (CSP stricte)", async () => {
    const panel = await (await fetch(`${baseUrl}/ui/personality-panel.js`)).text();
    expect(panel).not.toContain("window.confirm(");
    expect(panel).not.toContain("innerHTML");
    expect(panel).not.toContain(".style.");
    expect(panel).not.toContain('setAttribute("style"');
    const css = await (await fetch(`${baseUrl}/ui/config.css`)).text();
    for (const cls of [
      ".personality-rules",
      ".personality-rules__title",
      ".personality-rules__editor",
    ]) {
      expect(css, cls).toContain(cls);
    }
  });

  it("le markup de la page Instance compte exactement 9 onglets (Catalogue et Prompts ajoutés, aucun onglet Règles)", async () => {
    const body = await (await fetch(`${baseUrl}/config`)).text();
    // ⚠️ 9 onglets : 7 depuis la scission Instance / Bot (sous-lot 1b-4), plus
    // « Prompts » (2026-11-14) et « Catalogue » (lot A, 2026-11-19). Les RÈGLES
    // COMMUNES vivent DANS « Prompts » : il n'y a toujours aucun onglet « Règles ».
    expect([...body.matchAll(/role="tab"/g)].length).toBe(9);
    // ⚠️ GARDE MODIFIÉE : le panneau de la personnalité PARTAGÉE (règles
    // strictes, `personality.md`, archive, mémoire) est un réglage d'INSTANCE —
    // il vit dans `/config` (onglet « Modèles ») et NON sur la page d'un bot, où
    // il n'apparaissait que pour le bot ACTIF.
    expect(body).toContain('id="personality-root"');
    const bots = await (await fetch(`${baseUrl}/bots`)).text();
    expect(bots).not.toContain('id="personality-root"');
    expect(bots).toContain('id="tab-personnalite"');
    expect(body).not.toMatch(/\sstyle=/);
  });
});

describe("Libraire de Pi-Web — section /config et test de connexion (sans nouvel onglet)", () => {
  it("ajoute la section « Libraire » à l'onglet Système existant (9 onglets, aucun ajouté)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    // Groupe de champs dans l'onglet Système (aucun nouvel onglet). ⚠️ Le
    // catalogue a quitté `config.js` : il est servi par `config-fields.js`.
    expect(champs).toContain('id: "librarian"');
    expect(champs).toContain('tabs: { instance: "systeme" }');
    // ⚠️ Le groupe « notifications » (PWA + Web Push) et le groupe « affichage »
    // (fuseau des horodatages, `ui.timeZone`) ont rejoint l'onglet Système ; la
    // section « Images » (ComfyUI) a son ONGLET PROPRE. Le rattachement se lit
    // désormais dans `config-pages.js` (9 onglets de la page Instance).
    expect(js).toContain("groupesParOnglet(PAGE, GROUPS)");
    for (const path of ["librarian.baseUrl", "librarian.agentToken", "librarian.apiKey"]) {
      expect(champs, path).toContain(`path: "${path}"`);
    }
    // Aide en français : les TROIS cas réseau (déclarés dans le CATALOGUE).
    expect(champs).toContain("http://pi-web:3000");
    expect(champs).toContain("http://<ip>:3005");
    expect(champs).toContain("https://pi.holaf.fr");
    // Bouton « Tester la connexion » : route dédiée, résultat servi par le serveur.
    expect(js).toContain("testLibrarianConnection");
    expect(js).toContain("/api/config/librarian/test");
    expect(champs).toContain('test: "librarian"');
    // CSP stricte : aucune injection HTML, aucun style inline.
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain(".style.");
    expect(js).not.toContain('setAttribute("style"');
    // Le markup garde exactement 9 onglets (verrou de la page Instance).
    // ⚠️ GARDE MODIFIÉE (2026-11-19, lot A) : 8 → 9 avec l'onglet « Catalogue ».
    const body = await (await fetch(`${baseUrl}/config`)).text();
    expect([...body.matchAll(/role="tab"/g)].length).toBe(9);
    expect(body).toContain('id="group-systeme"');
    // La borne d'injection des sources est un réglage COMMUN (portée instance) :
    // elle vit dans « Système », avec un renvoi vers la page du bot.
    expect(champs).toContain('path: "sources.promptTotalChars"');
  });
});

describe("Images générées (ComfyUI) — onglet dédié « Images » et service same-origin", () => {
  it("a son ONGLET PROPRE (« Images »), avec le serveur ET les workflows dedans", async () => {
    const body = await (await fetch(`${baseUrl}/config`)).text();
    // ⚠️ Onglet DÉDIÉ : la gestion des images n'est plus noyée en bas de
    // « Système » (c'était introuvable).
    expect(body).toContain('id="tab-images"');
    expect(body).toContain('aria-controls="panel-images"');
    expect(body).toContain('id="panel-images"');
    // Le panneau « Système » ne porte PLUS la section Images.
    const systeme = body.slice(body.indexOf('id="panel-systeme"'), body.indexOf('id="panel-maintenance"'));
    expect(systeme).not.toContain('id="images-root"');
    expect(systeme).not.toContain('id="group-images"');
    // La section (champs serveur + panneau des workflows) vit dans SON onglet.
    const images = body.slice(body.indexOf('id="panel-images"'), body.indexOf('id="panel-agents"'));
    expect(images).toContain('id="group-images"');
    expect(images).toContain('id="images-root"');
    // ⚠️ GARDE MODIFIÉE (2026-11-19, LOT A) : 8 → 9 avec l'onglet « Catalogue ».
    expect([...body.matchAll(/role="tab"/g)].length).toBe(9);
    // CSP : aucun style inline dans le markup.
    expect(body).not.toMatch(/\sstyle=/);
  });

  it("le groupe de champs « images » est rattaché à l'onglet « images »", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    // ⚠️ Le catalogue déclare désormais l'ONGLET PAR PAGE (`tabs`), plus une
    // liste d'onglets par groupe.
    expect(champs).toContain('id: "images"');
    expect(champs).toContain('tabs: { instance: "images" }');
    // La liste des workflows est relue à CHAQUE affichage de l'onglet.
    expect(js).toContain('if (tabId === "images")');
  });

  it("déclare les champs du serveur et un bouton de test dédié (route ComfyUI)", async () => {
    const js = await (await fetch(`${baseUrl}/ui/config.js`)).text();
    const champs = await (await fetch(`${baseUrl}${CATALOGUE}`)).text();
    expect(champs).toContain('id: "images"');
    for (const path of ["images.baseUrl", "images.apiKey", "images.width", "images.height"]) {
      expect(champs, path).toContain(`path: "${path}"`);
    }
    expect(champs).toContain('test: "images"');
    expect(js).toContain("/api/images/test");
    expect(js).toContain("initImagesPanel");
    // La clé est un champ SECRET (jamais réaffichée en clair).
    expect(champs).toMatch(/path: "images\.apiKey",\s*\n\s*label: [^\n]+,\s*\n\s*kind: "secret"/);
    // CSP stricte côté page (LES DEUX fichiers servis).
    for (const source of [js, champs]) {
      expect(source).not.toContain("innerHTML");
      expect(source).not.toContain(".style.");
    }
  });

  it("sert le panneau des workflows (import au format API, sans injection HTML)", async () => {
    const response = await fetch(`${baseUrl}/ui/images-panel.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    const js = await response.text();
    // Les quatre routes de gestion des workflows.
    expect(js).toContain("/api/images/workflows");
    expect(js).toContain("/defaut");
    expect(js).toContain("HolafFetch.delete");
    // Les SEPT étiquettes sont NOMMÉES (affichage trouvées / manquantes), dont
    // YUKI_OUTPUT (l'image FINALE) et YUKI_FINAL_PROMPT (le prompt final AFFICHÉ).
    for (const label of [
      "YUKI_PROMPT",
      "YUKI_NEGATIVE",
      "YUKI_SEED",
      "YUKI_WIDTH",
      "YUKI_HEIGHT",
      "YUKI_OUTPUT",
      "YUKI_FINAL_PROMPT",
    ]) {
      expect(js, label).toContain(label);
    }
    // ⚠️ Le panneau DIT qu'un `PreviewImage` étiqueté convient (aucun fichier
    // permanent à stocker), ce qui se passe SANS l'étiquette, et qu'un nœud
    // d'AFFICHAGE de texte est attendu pour le prompt final.
    expect(js).toContain("PreviewImage");
    expect(js, "repli annoncé").toContain("PREMIÈRE image produite");
    expect(js, "nœud d'affichage").toContain("AFFICHER");
    // Export API expliqué à l'utilisateur.
    expect(js).toContain("Save (API");
    // ⚠️ ÉDITION : un bouton « Éditer » par workflow, et la zone des CONSIGNES
    // D'ÉCRITURE **DANS** le formulaire d'édition (plus noyée dans la carte),
    // avec son compteur et le texte d'aide qui dit à quoi ça sert.
    expect(js, "bouton Éditer").toContain('"Éditer"');
    expect(js, "éditeur en modale").toContain("HolafModal.open");
    expect(js, "compteur").toContain("/ ${MAX_DOCUMENTATION_CHARS}");
    expect(js, "aide sur les consignes").toContain("COMMENT ÉCRIRE la scène");
    expect(js, "consignes jamais envoyées").toContain("jamais envoyées au serveur ComfyUI");
    // Le NOM est la clé : l'éditeur DIT qu'il n'est pas modifiable.
    expect(js, "nom = clé").toContain("il n'est pas modifiable ici");
    // ÉTAT VIDE explicite + bouton d'import.
    expect(js, "état vide").toContain("Aucun workflow importé — importez-en un pour commencer");
    expect(js, "bouton d'import de l'état vide").toContain('"Importer un workflow"');
    // CSP stricte : DOM programmatique uniquement.
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("style=");
  });

  it("sert le bloc d'image dans le fil et son style (chemin same-origin)", async () => {
    const block = await (await fetch(`${baseUrl}/ui/image-block.js`)).text();
    expect(block).toContain("isSafeImageSrc");
    expect(block).not.toContain("innerHTML");
    // ⚠️ Le prompt final est affiché sous l'image, replié, avec le MÊME bouton
    // « copier » que les blocs de code (aucun second mécanisme).
    expect(block).toContain("createCopyButton");
    expect(block).toContain("generated-image__prompt");
    // ⚠️ La FICHE peut arriver APRÈS l'image : le bloc sait la compléter SOUS
    // l'image, sans jamais la déplacer.
    expect(block).toContain("setFinalPrompt");
    const app = await (await fetch(`${baseUrl}/ui/app.js`)).text();
    expect(app).toContain("createImageBlocks");
    // La trame de contrôle `image` est traitée AVANT le curseur `seq`.
    expect(app).toContain('type === "image"');
    // La fiche (prompt final) arrive par sa PROPRE trame de contrôle.
    expect(app).toContain('type === "image_final_prompt"');
    expect(app).toContain("imageBlocks.setFinalPrompt");

    // ACCUSÉ DE RÉCEPTION : module servi, câblé dans SA PROPRE bulle (message à
    // part entière), stylé, et jamais rendu par `innerHTML` (CSP).
    const ack = await (await fetch(`${baseUrl}/ui/ack-block.js`)).text();
    expect(ack).toContain("createAckBlocks");
    expect(ack).toContain("textContent");
    expect(ack).not.toContain("innerHTML");
    expect(app).toContain('type === "ack"');
    expect(app).toContain("ackBlocks.show(currentAssistant, frame.text, frame.source)");
    // Accusé PERSISTÉ : il revient avec le transcript après un rechargement, dans
    // sa propre bulle, AVANT la réponse.
    expect(app).toContain("ackBlocks.show(ackBubble, ackText)");
    // Aucune bulle vide : l'attente occupe la bulle du run dès son lancement.
    expect(app).toContain("ackBlocks.pending(currentAssistant)");
    const css = await (await fetch(`${baseUrl}/ui/config.css`)).text();
    expect(css).toContain(".image-workflow");
    const styles = await (await fetch(`${baseUrl}/ui/styles.css`)).text();
    expect(styles).toContain(".generated-image");
    expect(styles).toContain(".generated-image__prompt");
    expect(styles).toContain(".ack-block");
    expect(styles).toContain(".message__pending");
  });

  it("sert l'image en same-origin et refuse une traversée de répertoire", async () => {
    // Chemin inconnu ⇒ 404 (aucune fuite de fichier arbitraire).
    for (const path of [
      "/images/../../etc/passwd.png",
      "/images/00000000000000000000000000000000.png",
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, path).toBe(404);
    }
    // Route d'API : la liste est vide tant qu'aucun workflow n'est importé.
    const list = await fetch(`${baseUrl}/api/images/workflows`);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ workflows: [] });
    // Écriture sans l'en-tête de configuration ⇒ refusée.
    const refused = await fetch(`${baseUrl}/api/images/workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "manga", description: "x", workflow: {} }),
    });
    expect(refused.status).toBe(403);
  });
});
