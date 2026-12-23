/**
 * API d'administration de la mémoire durable de Yuki — `node:http`, aucun
 * framework.
 *
 * Routes (mêmes formes, avec ou sans bot) :
 *   GET  /api/memory            → état lisible (entrées courantes, dossier d'archive)
 *   POST /api/memory/reset      → ARCHIVE (récupérable) puis remet la mémoire à zéro
 *   DELETE /api/memory/entry/<id> → met un souvenir de côté (jamais effacé)
 *   GET  /api/memory/versions…  → versions de consolidation (liste/téléchargement)
 *   POST /api/memory/versions/<nom>/restore → restaure une version
 *
 * ⚠️ PAR BOT (`/api/bots/<id>/memory…`, même convention que
 * `/api/bots/<id>/consignes`) : la route lit et écrit le `memory.jsonl` DU BOT
 * demandé (`<state>/bots/<id>/memory.jsonl`). Un identifiant de bot inconnu est
 * un refus 404 NOMMÉ (`bot_inconnu`) — jamais un repli silencieux sur la mémoire
 * de la pile. Sans identifiant de bot, le comportement historique est inchangé
 * (mémoire du bot de la pile).
 *
 * ⚠️ C'est une action DÉCLENCHÉE PAR L'INTERFACE, jamais exposée au modèle :
 * aucune politique de tool, aucun `run_command`-like. « Réinitialiser » = METTRE
 * DE CÔTÉ (fichier renommé horodaté), pas effacer.
 *
 * ⚠️ Les écritures réutilisent les MÊMES garde-fous que `/api/config`
 * (`requireWriteGuards` : en-tête `X-Yuki-Config: 1` + contrôle `Origin`/`Host`).
 */

import type { IncomingHttpHeaders } from "node:http";

import { configWriteFlow, requireWriteGuards } from "./config.js";
import type { MemoryAdminPort } from "../../memory/index.js";
import { nomVersionValide } from "../../memory/consolidation-archive.js";
import type {
  ConsolidationVersion,
  EtatConsolidationVue,
  RapportConsolidation,
} from "../../memory/index.js";
import type { Logger } from "../../observability/logger.js";

/**
 * Port d'administration de la CONSOLIDATION HEBDOMADAIRE (lot 29).
 *
 * ⚠️ Séparé de `MemoryAdminPort` : la consolidation a son propre état (armement,
 * verrou) et ses propres archives versionnées. L'interface n'a besoin que de ces
 * quatre lectures/actions.
 */
export interface ConsolidationAdminPort {
  /** État complet (armement, réglages, versions, dernier rapport). */
  etat(): EtatConsolidationVue;
  /** Contenu du `memory.jsonl` d'une version (téléchargement), ou `null`. */
  telechargerVersion(nom: unknown): { nom: string; contenu: string; octets: number } | null;
  /** Restaure une version (atomique, index reconstruit), ou `null` si invalide. */
  restaurerVersion(nom: unknown): { nom: string; entrees: number; octets: number } | null;
  /** Rapport de la dernière passe (mesures comprises). */
  dernierRapport(): RapportConsolidation | null;
}

/** Mémoire d'UN bot : son port d'administration + sa consolidation éventuelle. */
export interface MemoryBotAdmin {
  readonly admin: MemoryAdminPort;
  readonly consolidation?: ConsolidationAdminPort;
  /** Nom affiché du bot (facultatif : l'interface nomme ce qu'elle affiche). */
  readonly nom?: string;
}

export interface MemoryApiDeps {
  /** Port d'administration de la mémoire (archivage récupérable + état). */
  admin: MemoryAdminPort;
  /** Consolidation hebdomadaire (absente ⇒ section masquée côté interface). */
  consolidation?: ConsolidationAdminPort;
  /**
   * Mémoire d'un bot (`/api/bots/<id>/memory…`). `undefined` ⇒ ce bot n'existe
   * pas (404 `bot_inconnu`) : JAMAIS un repli sur la mémoire de la pile.
   */
  pourBot?: (botId: string) => MemoryBotAdmin | undefined;
  logger: Logger;
  now?: () => number;
}

/** Cible résolue d'une requête : la mémoire de la pile, ou celle d'un bot. */
interface CibleMemoire {
  readonly admin: MemoryAdminPort;
  readonly consolidation?: ConsolidationAdminPort;
  /** Identifiant du bot visé (`undefined` ⇒ mémoire de la pile, comportement historique). */
  readonly bot?: string;
  readonly nom?: string;
}

export interface MemoryHttpResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface MemoryRequestInput {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  deps: MemoryApiDeps;
}

const JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

/** En-têtes du TÉLÉCHARGEMENT d'une version (fichier JSONL brut). */
const JSONL_HEADERS: Record<string, string> = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
};

/** Nombre maximal de souvenirs récents renvoyés à l'interface. */
export const MEMORY_RECENT_LIMIT = 50;

/** Préfixe de la route de mise de côté d'un souvenir. */
const ENTRY_PREFIX = "/api/memory/entry/";

/** Préfixe des VERSIONS de la consolidation hebdomadaire (lot 29). */
const VERSIONS_PREFIX = "/api/memory/versions/";

function json(status: number, body: unknown): MemoryHttpResponse {
  return { status, body, headers: JSON_HEADERS };
}

/**
 * Vue publique : nombre d'entrées courantes, dossier d'archive, et APERÇU des
 * souvenirs récents (contenu inclus : c'est une vue pour l'UTILISATEUR, jamais
 * exposée au modèle).
 */
function memoryView(cible: CibleMemoire): Record<string, unknown> {
  const info = cible.admin.info();
  return {
    // ⚠️ Champs de CADRAGE présents seulement pour la route PAR BOT : la réponse
    // historique (`/api/memory`) reste exactement la même.
    ...(cible.bot !== undefined ? { bot: cible.bot } : {}),
    ...(cible.nom !== undefined ? { nom: cible.nom } : {}),
    entries: info.entries,
    archiveDir: info.archiveDir,
    recent: cible.admin.list(MEMORY_RECENT_LIMIT),
    // CONSOLIDATION HEBDOMADAIRE (lot 29) : réglages effectifs, prochain passage,
    // versions archivées et DERNIER RAPPORT (mesures : tokens, budget, lots, %).
    consolidation: cible.consolidation ? cible.consolidation.etat() : null,
  };
}

function handleGet(cible: CibleMemoire): MemoryHttpResponse {
  return json(200, memoryView(cible));
}

/**
 * Archive la mémoire puis repart d'une mémoire vide. Journalise l'opération
 * (horodatage, taille, destination) SANS jamais écrire de contenu de souvenir.
 */
function handleReset(input: MemoryRequestInput, cible: CibleMemoire): MemoryHttpResponse {
  const guard = requireWriteGuards(input.headers);
  if (guard) return { status: guard.status, body: guard.body, headers: guard.headers };

  const result = cible.admin.resetMemory();
  input.deps.logger.info("memory.reset", {
    ...(cible.bot !== undefined ? { bot: cible.bot } : {}),
    at: result.at,
    archived: result.archived,
    entries: result.entries,
    bytes: result.bytes,
    // Chemin de l'archive (jamais son contenu) : permet de retrouver/restaurer.
    archive: result.archivePath,
    dir: result.archivePath === null ? cible.admin.info().archiveDir : undefined,
    flow: configWriteFlow(input.headers),
  });

  if (!result.archived) {
    return json(200, {
      reset: false,
      archived: false,
      entries: 0,
      bytes: 0,
      archivePath: null,
      at: result.at,
      message: "Aucune mémoire à réinitialiser : il n'y a aucun souvenir enregistré.",
    });
  }

  return json(200, {
    reset: true,
    archived: true,
    entries: result.entries,
    bytes: result.bytes,
    archivePath: result.archivePath,
    at: result.at,
    message:
      `Mémoire archivée (${result.entries} souvenir(s)) dans ${result.archivePath}. ` +
      "La mémoire est maintenant vide ; les prochaines conversations produiront de " +
      "nouveaux souvenirs.",
  });
}

/**
 * Met un souvenir DE CÔTÉ (copie récupérable puis retrait). ⚠️ Jamais un
 * effacement définitif : le souvenir est d'abord copié dans le fichier de mise
 * de côté, puis retiré du store (ligne `delete`). Le journal d'audit ne contient
 * JAMAIS le contenu du souvenir.
 */
function handleSetAside(
  input: MemoryRequestInput,
  cible: CibleMemoire,
  id: string,
): MemoryHttpResponse {
  const guard = requireWriteGuards(input.headers);
  if (guard) return { status: guard.status, body: guard.body, headers: guard.headers };

  const result = cible.admin.setAside(id);
  input.deps.logger.info("memory.set_aside", {
    ...(cible.bot !== undefined ? { bot: cible.bot } : {}),
    at: result.at,
    id,
    setAside: result.setAside,
    archive: result.archivePath,
    flow: configWriteFlow(input.headers),
  });

  if (!result.setAside) {
    return json(404, {
      setAside: false,
      id,
      message: "Souvenir introuvable : il a peut-être déjà été mis de côté.",
    });
  }

  return json(200, {
    setAside: true,
    id,
    archivePath: result.archivePath,
    at: result.at,
    message:
      `Souvenir mis de côté (récupérable dans ${result.archivePath}). ` +
      "Il ne sera plus rappelé ; ce n'est PAS une suppression définitive.",
  });
}

/**
 * Identifiant de bot d'un chemin `/api/bots/<id>/memory[/…]`, ou `null`.
 * ⚠️ Même convention que `/api/bots/<id>/consignes` : un seul bot par requête.
 */
export function botDeCheminMemoire(path: string): string | null {
  const match = /^\/api\/bots\/([^/]+)\/memory(?:\/.*)?$/u.exec(path);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** Vrai si le chemin relève de l'API d'administration de la mémoire. */
export function isMemoryPath(path: string): boolean {
  if (path === "/api/memory" || path.startsWith("/api/memory/")) return true;
  return botDeCheminMemoire(path) !== null;
}

/** Liste des versions de consolidation (aucune écriture). */
function handleVersions(cible: CibleMemoire): MemoryHttpResponse {
  if (!cible.consolidation) return json(200, { versions: [], archiveDir: "" });
  const etat = cible.consolidation.etat();
  const versions: ConsolidationVersion[] = etat.versions;
  return json(200, { versions, archiveDir: etat.archiveDir });
}

/**
 * TÉLÉCHARGE le `memory.jsonl` d'une version (état AVANT la passe).
 * ⚠️ Lecture seule, aucun garde-fou d'écriture — mais le nom est VALIDÉ
 * (regex stricte + confinement au dossier d'archives) : aucune traversée.
 */
function handleDownload(cible: CibleMemoire, nom: string): MemoryHttpResponse {
  if (!nomVersionValide(nom)) {
    return json(400, { error: "bad_version", nom, message: "Nom de version invalide." });
  }
  const contenu = cible.consolidation?.telechargerVersion(nom) ?? null;
  if (!contenu) {
    return json(404, { error: "not_found", nom, message: "Version introuvable." });
  }
  return {
    status: 200,
    body: contenu.contenu,
    headers: {
      ...JSONL_HEADERS,
      "content-disposition": `attachment; filename="memoire-${nom}.jsonl"`,
    },
  };
}

/** Compteurs de la version restaurée (journalisés : jamais le contenu). */
function handleRestore(
  input: MemoryRequestInput,
  cible: CibleMemoire,
  nom: string,
): MemoryHttpResponse {
  const guard = requireWriteGuards(input.headers);
  if (guard) return { status: guard.status, body: guard.body, headers: guard.headers };
  if (!nomVersionValide(nom)) {
    return json(400, { error: "bad_version", nom, message: "Nom de version invalide." });
  }
  const resultat = cible.consolidation?.restaurerVersion(nom) ?? null;
  if (!resultat) {
    return json(404, { error: "not_found", nom, message: "Version introuvable." });
  }
  input.deps.logger.info("memory.version.restore", {
    ...(cible.bot !== undefined ? { bot: cible.bot } : {}),
    version: resultat.nom,
    entrees: resultat.entrees,
    octets: resultat.octets,
    flow: configWriteFlow(input.headers),
  });
  return json(200, {
    restaure: true,
    nom: resultat.nom,
    entrees: resultat.entrees,
    octets: resultat.octets,
    message:
      `Mémoire restaurée depuis la version ${resultat.nom} ` +
      `(${resultat.entrees} souvenir(s)). L'index de recherche a été reconstruit.`,
  });
}

/** Résout la cible (pile ou bot) et normalise le chemin vers `/api/memory…`. */
function resoudreCible(
  input: MemoryRequestInput,
): { path: string; cible: CibleMemoire } | { response: MemoryHttpResponse } {
  const botId = botDeCheminMemoire(input.path);
  if (botId === null) {
    // Route historique : la mémoire de la pile, comportement INCHANGÉ.
    return {
      path: input.path,
      cible: {
        admin: input.deps.admin,
        ...(input.deps.consolidation !== undefined
          ? { consolidation: input.deps.consolidation }
          : {}),
      },
    };
  }
  // ⚠️ Aucun repli : un bot inconnu (ou sans port) est un refus NOMMÉ.
  const trouve = input.deps.pourBot?.(botId);
  if (trouve === undefined) {
    return {
      response: json(404, {
        error: "bot_inconnu",
        code: "bot_inconnu",
        bot: botId,
        message: `Le bot « ${botId} » n'existe pas : sa mémoire ne peut être ni lue ni modifiée.`,
      }),
    };
  }
  const suffixe = input.path.replace(/^\/api\/bots\/[^/]+\/memory/u, "");
  return { path: `/api/memory${suffixe}`, cible: { ...trouve, bot: botId } };
}

/** Traite une requête d'administration de la mémoire et renvoie la réponse HTTP. */
export function handleMemoryRequest(input: MemoryRequestInput): MemoryHttpResponse {
  const { method } = input;
  const resolution = resoudreCible(input);
  if ("response" in resolution) return resolution.response;
  const { path, cible } = resolution;
  if (path === "/api/memory") {
    if (method === "GET" || method === "HEAD") return handleGet(cible);
    return json(405, { error: "method_not_allowed", method });
  }
  if (path === "/api/memory/reset") {
    if (method === "POST") return handleReset(input, cible);
    return json(405, { error: "method_not_allowed", method });
  }
  if (path === "/api/memory/versions") {
    if (method === "GET" || method === "HEAD") return handleVersions(cible);
    return json(405, { error: "method_not_allowed", method });
  }
  if (path.startsWith(VERSIONS_PREFIX)) {
    const reste = path.slice(VERSIONS_PREFIX.length);
    const separateur = reste.lastIndexOf("/");
    if (separateur <= 0) return json(404, { error: "not_found", path });
    let nom: string;
    try {
      nom = decodeURIComponent(reste.slice(0, separateur)).trim();
    } catch {
      return json(400, { error: "bad_version" });
    }
    const action = reste.slice(separateur + 1);
    if (action === "download") {
      if (method === "GET" || method === "HEAD") return handleDownload(cible, nom);
      return json(405, { error: "method_not_allowed", method });
    }
    if (action === "restore") {
      if (method === "POST") return handleRestore(input, cible, nom);
      return json(405, { error: "method_not_allowed", method });
    }
    return json(404, { error: "not_found", path });
  }
  if (path.startsWith(ENTRY_PREFIX)) {
    const rawId = path.slice(ENTRY_PREFIX.length);
    let id: string;
    try {
      id = decodeURIComponent(rawId).trim();
    } catch {
      return json(400, { error: "bad_id" });
    }
    if (id.length === 0) return json(400, { error: "bad_id" });
    if (method === "DELETE") return handleSetAside(input, cible, id);
    return json(405, { error: "method_not_allowed", method });
  }
  return json(404, { error: "not_found", path });
}
