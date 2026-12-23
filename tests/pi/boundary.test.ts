/**
 * Test de frontière renforcé (Lot 2) — 3 invariants.
 *
 * 1. Tout import `@earendil-works/...` doit être dans une ALLOWLIST explicite.
 * 2. Aucun fichier de `src/llm/**`, `src/jobs/**`, `src/delegation/**`
 *    n'importe `@earendil-works/...` NI `typebox`.
 * 3. Aucun fichier hors `src/pi/**` n'importe depuis `src/pi/sdk/**`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

const SRC_DIR = join(process.cwd(), "src");

/** Allowlist explicite des fichiers pouvant importer le SDK Pi. */
const SDK_ALLOWLIST = [
  "src/pi/sdk-host.ts",
  "src/pi/sdk/model-runtime.ts",
  "src/pi/sdk/session-factory.ts",
  "src/pi/sdk/heavy-worker.ts",
  "src/pi/sdk/prompt-writer.ts",
  "src/pi/sdk/remote-run-tools.ts",
  "src/pi/sdk/channel-post-tool.ts",
  "src/pi/sdk/scheduled-send-tool.ts",
  "src/pi/sdk/delegate-tools.ts",
  "src/pi/sdk/execution-tools.ts",
  "src/pi/sdk/memory-extension.ts",
  "src/pi/sdk/reactions-extension.ts",
  // ⚠️ SUPPRIMÉ ici : `src/pi/sdk/personality-extension.ts` n'existe plus — il
  // était la SECONDE source de personnalité (concaténée à la fin du prompt, donc
  // gagnante). Une seule source : `prompts.personnalite`.
  "src/pi/sdk/rules-extension.ts",
  "src/pi/sdk/agent-roster-extension.ts",
  "src/pi/sdk/delegation-extension.ts",
  "src/pi/sdk/heritage-extension.ts",
  "src/pi/sdk/ack-extension.ts",
  "src/pi/sdk/heritage-tools.ts",
  "src/pi/sdk/conversation-archive-tools.ts",
  "src/pi/sdk/librarian-tools.ts",
  "src/pi/sdk/send-file-tool.ts",
  "src/pi/sdk/list-files-tool.ts",
  "src/pi/sdk/read-file-tool.ts",
  "src/pi/sdk/image-tools.ts",
  "src/pi/sdk/image-styles-extension.ts",
  "src/pi/sdk/vision-resize.ts",
  "src/pi/sdk/image-budget-extension.ts",
  // ⚠️ REFUS des outils longs dans un run de canal (lot 23) : ce fichier n'enrobe
  // que les DÉFINITIONS d'outils — c'est le seul endroit où l'outil peut refuser
  // lui-même, et il n'expose aucun type du SDK hors de `src/pi/**`.
  "src/pi/sdk/long-tool-guard.ts",
  // ⚠️ ENVOI DE MESSAGE dans la conversation courante (`envoyer_message`, lot 27) :
  // définition d'outil seulement — elle ne laisse passer ni type du SDK ni celui de
  // typebox hors de `src/pi/**` (la façade n'exporte que ses types à elle).
  "src/pi/sdk/send-message-tool.ts",
  // ⚠️ TÂCHE PLANIFIÉE (`planifier_tache`, lot 31) : définition d'outil seulement — même
  // périmètre étroit que `scheduled-send-tool.ts` (aucun type du SDK hors de `src/pi/**`).
  "src/pi/sdk/planifier-tache-tool.ts",
  // ⚠️ AJOUTÉ (2026-11-22) : GESTION DES TÂCHES (`lister_taches`, `modifier_tache`,
  // `supprimer_tache`) — définition d'outils seulement, même périmètre étroit : aucun
  // type du SDK ni de typebox ne sort de `src/pi/**` (elle n'importe que des TYPES de
  // `planifier-tache-tool.ts`, effacés à la compilation).
  "src/pi/sdk/taches-gestion-tools.ts",
  // ⚠️ AJOUTÉ (2026-11-14) : CONSIGNES DURABLES du bot — une extension qui
  // insère ses blocs dans le prompt du tour, et quatre définitions d'outils.
  // Même périmètre étroit que les autres : aucun type du SDK ni de typebox ne
  // sort de `src/pi/**` (la façade n'expose que ses propres types).
  "src/pi/sdk/consignes-extension.ts",
  "src/pi/sdk/consignes-tools.ts",
  // ⚠️ AJOUTÉ (2026-11-14) : PROMPT DU TOUR — l'extension qui repose le prompt
  // système à chaque tour (identité, personnalité, prompt du rôle, outils) : c'est
  // ce qui rend une édition de personnalité effective au message suivant, sans
  // redémarrage (bug `grolaf`). Elle ne reçoit que `PortPromptDuTour`
  // (`src/llm/prompt-du-tour.ts`) : aucun type du SDK ne sort de `src/pi/**`.
  "src/pi/sdk/prompt-du-tour-extension.ts",
  // ⚠️ AJOUTÉ (lot 3 MCP) : OUTILS DES SERVEURS MCP (`mcp_<serveur>_<outil>`) —
  // une définition d'outil par outil DÉCOUVERT au démarrage. Même périmètre
  // étroit que les autres : elle n'importe que des TYPES de `src/mcp/decouverte.ts`
  // (aucun type du SDK ni de typebox ne sort de `src/pi/**`) et le schéma vient
  // du serveur (`Type.Unsafe`).
  "src/pi/sdk/mcp-tools.ts",
  // ⚠️ AJOUTÉ (case `mcp.serveurs[].agentDedie`) : OUTIL UNIQUE d'un serveur MCP
  // confié à un AGENT DÉDIÉ (`agent_mcp_<serveur>`) — une définition d'outil par
  // serveur. Même périmètre étroit que `mcp-tools.ts` : elle n'importe que des
  // TYPES de `src/mcp/agent-dedie.ts` (aucun type du SDK ni de typebox ne sort de
  // `src/pi/**`).
  "src/pi/sdk/mcp-agent-tools.ts",
].map((path) => path.split("/").join(sep));

const SDK_IMPORT =
  /(?:\bimport\b|\bexport\b)[^;]*?\bfrom\s*["']@earendil-works\/[^"']+["']|\bimport\s*\(\s*["']@earendil-works\/[^"']+["']\s*\)/;

const TYPEBOX_IMPORT =
  /(?:\bimport\b|\bexport\b)[^;]*?\bfrom\s*["']typebox["']|\bimport\s*\(\s*["']typebox["']\s*\)/;

const PI_SDK_IMPORT = /\bfrom\s*["'][^"']*pi\/sdk[^"']*["']/;

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

function rel(file: string): string {
  return relative(process.cwd(), file).split(sep).join("/");
}

function isUnder(file: string, domain: string): boolean {
  return rel(file).startsWith(`src/${domain}/`);
}

describe("frontière SDK Pi", () => {
  const files = listTsFiles(SRC_DIR);
  const allowlistAbs = new Set(
    SDK_ALLOWLIST.map((relativePath) => join(process.cwd(), relativePath)),
  );

  it("invariant 1 — tout import SDK est dans l'allowlist explicite", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (allowlistAbs.has(file)) continue;
      if (SDK_IMPORT.test(readFileSync(file, "utf8"))) {
        offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("invariant 1 — chaque fichier de l'allowlist importe bien le SDK", () => {
    for (const relativePath of SDK_ALLOWLIST) {
      const abs = join(process.cwd(), relativePath);
      expect(SDK_IMPORT.test(readFileSync(abs, "utf8"))).toBe(true);
    }
  });

  it("invariant 2 — llm/jobs/delegation n'importent ni SDK ni typebox", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (
        !isUnder(file, "llm") &&
        !isUnder(file, "jobs") &&
        !isUnder(file, "delegation")
      ) {
        continue;
      }
      const content = readFileSync(file, "utf8");
      if (SDK_IMPORT.test(content) || TYPEBOX_IMPORT.test(content)) {
        offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("invariant 2 bis — src/config n'importe ni SDK ni typebox", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (!isUnder(file, "config")) continue;
      const content = readFileSync(file, "utf8");
      if (SDK_IMPORT.test(content) || TYPEBOX_IMPORT.test(content)) {
        offenders.push(rel(file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("invariant 3 — rien hors src/pi n'importe depuis src/pi/sdk", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const relativePath = rel(file);
      if (relativePath.startsWith("src/pi/")) continue;
      if (PI_SDK_IMPORT.test(readFileSync(file, "utf8"))) {
        offenders.push(relativePath);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("invariant 4 — l'administration de l'archive n'est JAMAIS exposée au modèle (src/pi)", () => {
    // L'écriture de l'archive « vie antérieure » est réservée à l'INTERFACE
    // (`/api/self/heritage` + `HeritageAdminService`). AUCUN fichier de src/pi ne
    // doit y référer : le modèle ne voit que le port de LECTURE SEULE.
    const offenders: string[] = [];
    for (const file of files) {
      const relativePath = rel(file);
      if (!relativePath.startsWith("src/pi/")) continue;
      if (/HeritageAdmin|heritage-admin|\/api\/self\/heritage/.test(readFileSync(file, "utf8"))) {
        offenders.push(relativePath);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("invariant 5 — l'administration des RÈGLES n'est JAMAIS exposée au modèle (src/pi)", () => {
    // L'écriture de `rules.md` est réservée à l'INTERFACE (`/api/self/rules` +
    // `RulesStore`), éditable uniquement par l'utilisateur. AUCUN fichier de
    // src/pi ne doit y référer : le modèle ne voit que le port de LECTURE SEULE
    // (`RulesPort`), aucun outil d'écriture.
    const offenders: string[] = [];
    for (const file of files) {
      const relativePath = rel(file);
      if (!relativePath.startsWith("src/pi/")) continue;
      if (/RulesAdmin|RulesStore|\/api\/self\/rules/.test(readFileSync(file, "utf8"))) {
        offenders.push(relativePath);
      }
    }
    expect(offenders).toEqual([]);
  });
});
