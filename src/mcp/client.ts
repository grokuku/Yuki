/**
 * Client MCP « Streamable HTTP » (lot 1 — TRANSPORT SEUL, aucune dépendance :
 * `fetch` natif, Node >= 22).
 *
 * ⚠️ CE QUE CE TRANSPORT FAIT — et RIEN de plus :
 *
 *   POST <url>   Content-Type: application/json
 *                Accept: application/json
 *                Authorization: Bearer <jeton>
 *                MCP-Protocol-Version: <version négociée>   (APRÈS l'initialize)
 *
 *  - réponse JSON unique (`application/json`) : **aucun SSE n'est ouvert**, et
 *    le client n'émet JAMAIS de `GET` (le serveur répond `405` sur `GET` : un
 *    flux serveur→client n'existe pas dans ce lot) ;
 *  - message JSON-RPC 2.0 par requête : `initialize` →
 *    `notifications/initialized` → `tools/list` → `tools/call`, plus `ping` ;
 *  - `notifications/initialized` répond `202` **sans corps** : c'est un SUCCÈS,
 *    pas une erreur (JSON-RPC 2.0 : une notification n'a pas de réponse) ;
 *  - le serveur est **SANS ÉTAT** : `Mcp-Session-Id` n'est ni lu ni renvoyé.
 *    ⚠️ Conséquence : CHAQUE requête refait le travail d'initialisation côté
 *    serveur, et un client peut être recréé à tout moment sans rien perdre ;
 *  - l'en-tête `MCP-Protocol-Version` porte la version **renvoyée** par
 *    `initialize` (négociation), jamais celle qu'on a demandée. Il est ABSENT de
 *    la requête `initialize` elle-même (aucune version n'est négociée avant).
 *
 * ⚠️ TOUT EST BORNÉ : délai par requête (`AbortSignal.timeout`, paramétrable),
 * plafond du corps de requête (jamais envoyé au-delà) et plafond du corps de
 * réponse (lecture interrompue au-delà, sans accumuler en mémoire).
 *
 * ⚠️ LE JETON N'EST JAMAIS DIVULGUÉ : il ne part que dans l'en-tête
 * `Authorization`, n'entre dans aucun message d'erreur, et tout texte venu du
 * serveur est masqué (`masquerJeton`) avant d'être recopié dans une erreur.
 *
 * ⚠️ `tools/call` rend le résultat TEL QUEL : `isError: true` est un RÉSULTAT
 * (l'outil a échoué et le dit), jamais une exception. Seuls les échecs de
 * TRANSPORT (statut HTTP, erreur JSON-RPC, réseau, délai, corps illisible)
 * lèvent une `McpError`.
 *
 * ⚠️ Ce module n'est câblé NULLE PART (ni outils, ni allowlist, ni host, ni
 * prompt) : c'est le lot 3.
 */

import {
  MCP_ERROR_MESSAGES,
  McpError,
  type McpContenuOutil,
  type McpErrorCode,
  type McpInitialisation,
  type McpInfoServeur,
  type McpOutil,
  type McpReponseJsonRpc,
  type McpResultatAppel,
} from "./types.js";

/** Version de protocole demandée par défaut (`initialize`), écho du serveur. */
export const PROTOCOLE_VERSION_DEFAUT = "2025-06-18";

/** Versions que CE client sait parler (le serveur en refuse d'autres en 400). */
export const PROTOCOLES_CONNUS: readonly string[] = ["2025-06-18", "2025-03-26"];

/** Délai d'UNE requête HTTP vers le serveur MCP (ms). */
export const DELAI_MCP_DEFAUT_MS = 30_000;

/** Plafond du corps de RÉPONSE lu (octets) — au-delà : `response_too_large`. */
export const MAX_REPONSE_MCP_OCTETS = 2 * 1024 * 1024;

/**
 * Plafond du corps de REQUÊTE (octets) — au-delà : refus AVANT l'envoi.
 * ⚠️ Même plafond que le serveur (`MAX_CORPS_OCTETS` = 1 Mio) : inutile
 * d'envoyer un corps que le serveur refusera en 413.
 */
export const MAX_REQUETE_MCP_OCTETS = 1024 * 1024;

/** Bornes de lecture d'un corps d'ERREUR (message recopié, jamais un dump). */
const MAX_CORPS_ERREUR_OCTETS = 8 * 1024;

/** Pages de `tools/list` suivies au maximum (`nextCursor`), garde-fou anti-boucle. */
const MAX_PAGES_OUTILS = 20;

/** Identité déclarée par Yuki dans `initialize` (`clientInfo`). */
export const NOM_CLIENT_MCP = "yuki";
export const VERSION_CLIENT_MCP = "1.0.0";

/** Options de création d'un client MCP (une instance = UN serveur déclaré). */
export interface OptionsClientMcp {
  /** URL complète de l'endpoint (`http://…/mcp`). */
  url: string;
  /** Jeton du coffre (`YUKI_MCP_<BOT>__<SERVEUR>`). Jamais journalisé. */
  jeton: string;
  /** `fetch` injectable (tests). Défaut : le `fetch` natif. */
  fetchImpl?: typeof fetch;
  /** Délai par requête (ms). Défaut : `DELAI_MCP_DEFAUT_MS`. */
  timeoutMs?: number;
  /** Plafond du corps de réponse (octets). Défaut : `MAX_REPONSE_MCP_OCTETS`. */
  maxReponseOctets?: number;
  /** Plafond du corps de requête (octets). Défaut : `MAX_REQUETE_MCP_OCTETS`. */
  maxRequeteOctets?: number;
  /** Version demandée à `initialize`. Défaut : `PROTOCOLE_VERSION_DEFAUT`. */
  versionDemandee?: string;
  /** Annulation externe facultative (interruption d'un tour, arrêt). */
  signal?: AbortSignal;
}

/**
 * Client MCP d'UN serveur — l'instance garde la version négociée, rien d'autre
 * (serveur SANS ÉTAT : aucun identifiant de session à conserver).
 */
export interface ClientMcp {
  /** URL normalisée de l'endpoint (sans jeton). */
  readonly url: string;
  /** Version de protocole NÉGOCIÉE (`undefined` tant qu'`initialize` n'a pas réussi). */
  readonly versionProtocole: string | undefined;
  /** `initialize` puis `notifications/initialized` (202 sans corps accepté). */
  initialize(): Promise<McpInitialisation>;
  /** `ping` — sonde de joignabilité (JSON-RPC `{}`), utilisable avant `initialize`. */
  ping(): Promise<void>;
  /** `tools/list` — outils visibles MAINTENANT (dépend des permissions du jeton). */
  listerOutils(): Promise<McpOutil[]>;
  /**
   * `tools/call` — le résultat est rendu TEL QUEL (`isError: true` n'est PAS une
   * exception). `nom` est le nom BRUT côté serveur, pas le nom exposé au modèle.
   */
  appelerOutil(nom: string, args?: Record<string, unknown>): Promise<McpResultatAppel>;
}

/** Normalise l'URL d'un serveur MCP (schéma http/https, requête et fragment retirés). */
export function normaliserUrlMcp(valeur: string): string {
  const brut = String(valeur ?? "").trim();
  if (brut === "") {
    throw new McpError("not_configured", MCP_ERROR_MESSAGES["not_configured"]);
  }
  let url: URL;
  try {
    url = new URL(brut);
  } catch {
    throw new McpError(
      "invalid_url",
      `L'URL du serveur MCP est invalide : « ${brut} ». Attendu une URL complète ` +
        "(ex. http://127.0.0.1:8188/mcp).",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new McpError(
      "invalid_url",
      `Le schéma « ${url.protocol.replace(":", "")} » n'est pas accepté pour un serveur ` +
        "MCP : utilisez http:// ou https://.",
    );
  }
  const chemin = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${chemin}`;
}

/** Masque le jeton dans un texte quelconque (défense en profondeur). */
export function masquerJeton(texte: string, jeton: string): string {
  const secret = String(jeton ?? "").trim();
  if (secret === "" || texte === "") return texte;
  return texte.split(secret).join("«jeton masqué»");
}

/** Code système d'un échec `fetch` (Node) — jamais le jeton. */
function codeReseau(error: unknown): string | undefined {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const code = (cause as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  const direct = (error as { code?: unknown } | null)?.code;
  if (typeof direct === "string") return direct;
  const nom = (error as { name?: unknown } | null)?.name;
  return typeof nom === "string" ? nom : undefined;
}

/** Texte lisible d'une erreur inconnue (jamais un objet complet). */
function messageDe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? "");
}

/** Traduit un échec de connexion en message français FIDÈLE au code observé. */
function echecReseau(error: unknown, url: string, jeton: string): McpError {
  const code = codeReseau(error);
  const detail =
    code === "ECONNREFUSED"
      ? "connexion refusée (aucun service à cette adresse/port)"
      : code === "ENOTFOUND"
        ? "nom d'hôte introuvable (DNS)"
        : code === "EAI_AGAIN"
          ? "résolution DNS temporairement indisponible"
          : code === "ECONNRESET"
            ? "connexion réinitialisée par le serveur"
            : code === "ETIMEDOUT"
              ? "délai réseau dépassé"
              : code === "EHOSTUNREACH" || code === "ENETUNREACH"
                ? "réseau injoignable"
                : code?.startsWith("CERT") || code?.startsWith("DEPTH_ZERO")
                  ? `certificat refusé (${code})`
                  : masquerJeton(messageDe(error), jeton);
  return new McpError(
    "unreachable",
    `Serveur MCP INJOIGNABLE à l'adresse ${url} : ${detail}. Vérifiez l'URL du serveur, ` +
      "son port et que le serveur est démarré.",
    { causeCode: code, cause: error },
  );
}

/** Extrait le message d'erreur lisible d'un corps d'erreur (borné, masqué). */
function messageErreurServeur(texte: string, jeton: string): string | undefined {
  const borne = texte.slice(0, MAX_CORPS_ERREUR_OCTETS).trim();
  if (borne === "") return undefined;
  try {
    const parsed = JSON.parse(borne) as Record<string, unknown>;
    const erreur = parsed?.error;
    if (typeof erreur === "string") return masquerJeton(erreur, jeton);
    if (erreur && typeof erreur === "object" && !Array.isArray(erreur)) {
      const message = (erreur as Record<string, unknown>).message;
      if (typeof message === "string") return masquerJeton(message, jeton);
    }
    const message = parsed?.message;
    if (typeof message === "string") return masquerJeton(message, jeton);
  } catch {
    // Corps non JSON : on garde le texte brut, borné.
  }
  return masquerJeton(borne, jeton);
}

/** Code JSON-RPC porté par un corps d'erreur, si le corps en contient un. */
function codeJsonRpcDe(texte: string): number | undefined {
  try {
    const parsed = JSON.parse(texte.slice(0, MAX_CORPS_ERREUR_OCTETS)) as Record<string, unknown>;
    const erreur = parsed?.error as Record<string, unknown> | undefined;
    const code = erreur?.code;
    return typeof code === "number" && Number.isFinite(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

interface Delai {
  signal: AbortSignal;
  /** Vrai si c'est NOTRE délai qui a coupé (et non le signal externe). */
  expire: () => boolean;
}

class ClientMcpHttp implements ClientMcp {
  readonly url: string;
  private readonly jeton: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxReponseOctets: number;
  private readonly maxRequeteOctets: number;
  private readonly versionDemandee: string;
  private readonly signalExterne: AbortSignal | undefined;
  private prochainId = 1;
  private versionNegoctee: string | undefined;

  constructor(options: OptionsClientMcp) {
    // ⚠️ L'URL est validée AVANT tout appel réseau ; le jeton est exigé non vide
    // (un `Authorization: Bearer ` vide serait refusé par le serveur en 401).
    this.url = normaliserUrlMcp(options.url);
    const jeton = String(options.jeton ?? "").trim();
    if (jeton === "") {
      throw new McpError(
        "not_configured",
        "Aucun jeton pour ce serveur MCP : renseignez le jeton du coffre " +
          "(YUKI_MCP_<BOT>__<SERVEUR>) avant d'appeler le serveur.",
      );
    }
    this.jeton = jeton;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? DELAI_MCP_DEFAUT_MS) || DELAI_MCP_DEFAUT_MS);
    this.maxReponseOctets = Math.max(
      1,
      Math.trunc(options.maxReponseOctets ?? MAX_REPONSE_MCP_OCTETS) || MAX_REPONSE_MCP_OCTETS,
    );
    this.maxRequeteOctets = Math.max(
      1,
      Math.trunc(options.maxRequeteOctets ?? MAX_REQUETE_MCP_OCTETS) || MAX_REQUETE_MCP_OCTETS,
    );
    const demandee = String(options.versionDemandee ?? PROTOCOLE_VERSION_DEFAUT).trim();
    this.versionDemandee = PROTOCOLES_CONNUS.includes(demandee)
      ? demandee
      : PROTOCOLE_VERSION_DEFAUT;
    this.signalExterne = options.signal;
  }

  get versionProtocole(): string | undefined {
    return this.versionNegoctee;
  }

  /** Signaux d'UNE requête (annulation externe + délai propre à cet appel). */
  private delai(): Delai {
    const delai = AbortSignal.timeout(this.timeoutMs);
    const externe = this.signalExterne;
    if (!externe) return { signal: delai, expire: () => delai.aborted };
    return {
      signal: AbortSignal.any([externe, delai]),
      expire: () => delai.aborted,
    };
  }

  private erreurTimeout(): McpError {
    return new McpError(
      "timeout",
      `Le serveur MCP n'a pas répondu en ${Math.round(this.timeoutMs / 100) / 10} s ` +
        `(${this.url}).`,
    );
  }

  private erreurAnnulee(cause?: unknown): McpError {
    return new McpError("cancelled", MCP_ERROR_MESSAGES["cancelled"], { cause });
  }

  /** Traduit une exception survenue APRÈS l'en-tête HTTP (lecture du corps). */
  private traduireEchec(error: unknown, delai: Delai): McpError {
    if (error instanceof McpError) return error;
    if (delai.expire()) return this.erreurTimeout();
    if (this.signalExterne?.aborted) return this.erreurAnnulee(error);
    return echecReseau(error, this.url, this.jeton);
  }

  /** Code d'erreur associé à un statut HTTP d'échec (cause observée). */
  private codeDuStatut(statut: number, corps: string): McpErrorCode {
    if (statut === 401) return "unauthorized";
    if (statut === 403) return "forbidden";
    if (statut === 413) return "payload_too_large";
    if (statut === 503) return "server_unavailable";
    if (statut === 400) {
      // ⚠️ Le serveur répond 400 pour une version de protocole refusée
      // (JSON-RPC -32600) ET pour un JSON illisible (-32700) : la distinction
      // est OBSERVÉE dans le corps, jamais devinée.
      return codeJsonRpcDe(corps) === -32700 ? "invalid_request" : "protocol_version_refused";
    }
    return "http_error";
  }

  /** Traduit un statut HTTP d'échec en erreur typée (message français fidèle). */
  private erreurHttp(statut: number, corps: string): McpError {
    const serveur = messageErreurServeur(corps, this.jeton);
    const detail = serveur ? ` Message du serveur : ${serveur}` : "";
    const code = this.codeDuStatut(statut, corps);
    const base = `${MCP_ERROR_MESSAGES[code]} (HTTP ${statut})`;
    return new McpError(code, `${base} sur ${this.url}.${detail}`, {
      status: statut,
      serverMessage: serveur,
    });
  }

  /** Lit un corps de réponse en RESPECTANT le plafond (jamais tout en mémoire). */
  private async lireCorps(response: Response, maxOctets: number, codeErreur: McpErrorCode): Promise<string> {
    const annonce = response.headers.get("content-length");
    if (annonce !== null) {
      const n = Number(annonce);
      if (Number.isFinite(n) && n > maxOctets) {
        throw new McpError(
          codeErreur,
          `${MCP_ERROR_MESSAGES[codeErreur]} (${Math.round(n / 1024)} Kio annoncés, plafond ` +
            `${Math.round(maxOctets / 1024)} Kio) sur ${this.url}.`,
          { status: response.status },
        );
      }
    }
    const corps = response.body;
    if (!corps) {
      const octets = new Uint8Array(await response.arrayBuffer());
      if (octets.byteLength > maxOctets) {
        throw new McpError(
          codeErreur,
          `${MCP_ERROR_MESSAGES[codeErreur]} (${octets.byteLength} octets, plafond ` +
            `${maxOctets}) sur ${this.url}.`,
          { status: response.status },
        );
      }
      return new TextDecoder().decode(octets);
    }
    const lecteur = corps.getReader();
    const morceaux: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await lecteur.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxOctets) {
          throw new McpError(
            codeErreur,
            `${MCP_ERROR_MESSAGES[codeErreur]} (plus de ${Math.round(maxOctets / 1024)} Kio) ` +
              `sur ${this.url}.`,
            { status: response.status },
          );
        }
        morceaux.push(value);
      }
    } finally {
      // Libère la connexion sans jamais laisser une lecture en suspens.
      try {
        await lecteur.cancel();
      } catch {
        // Flux déjà terminé : rien à annuler.
      }
    }
    const entier = new Uint8Array(total);
    let position = 0;
    for (const morceau of morceaux) {
      entier.set(morceau, position);
      position += morceau.byteLength;
    }
    return new TextDecoder().decode(entier);
  }

  /**
   * Le CŒUR du transport : UN POST JSON-RPC borné, authentifié, à réponse JSON.
   *
   * @param methode Méthode JSON-RPC (`initialize`, `notifications/initialized`, …).
   * @param params  Paramètres (`undefined` ⇒ champ `params` OMIS du message).
   * @param notification Vrai pour une notification (aucun `id`, réponse vide attendue).
   * @param envoyerVersion Faux pour `initialize` (aucune version négociée encore).
   * @returns Le champ `result` (ou `undefined` pour une notification acceptée).
   */
  private async poster(
    methode: string,
    params: unknown,
    options: { notification: boolean; envoyerVersion: boolean },
  ): Promise<unknown> {
    const message: Record<string, unknown> = { jsonrpc: "2.0", method: methode };
    const id = options.notification ? undefined : this.prochainId++;
    if (id !== undefined) message.id = id;
    if (params !== undefined) message.params = params;

    let corps: string;
    try {
      corps = JSON.stringify(message);
    } catch (error) {
      throw new McpError(
        "invalid_request",
        `Les paramètres de « ${methode} » ne sont pas sérialisables en JSON : ` +
          `${masquerJeton(messageDe(error), this.jeton)}`,
        { cause: error },
      );
    }
    const octets = Buffer.byteLength(corps, "utf8");
    if (octets > this.maxRequeteOctets) {
      throw new McpError(
        "request_too_large",
        `${MCP_ERROR_MESSAGES["request_too_large"]} (${octets} octets pour « ${methode} », ` +
          `plafond ${this.maxRequeteOctets}).`,
      );
    }

    const entetes: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${this.jeton}`,
    };
    // ⚠️ APRÈS l'initialize SEULEMENT, et avec la version NÉGOCIÉE.
    if (options.envoyerVersion && this.versionNegoctee !== undefined) {
      entetes["mcp-protocol-version"] = this.versionNegoctee;
    }

    const delai = this.delai();
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: entetes,
        body: corps,
        signal: delai.signal,
      });
    } catch (error) {
      if (delai.expire()) throw this.erreurTimeout();
      if (this.signalExterne?.aborted) throw this.erreurAnnulee(error);
      throw echecReseau(error, this.url, this.jeton);
    }

    if (!response.ok) {
      // Corps d'erreur lu BORNÉ : il ne sert qu'à composer un message honnête.
      let texte = "";
      try {
        texte = await this.lireCorps(response, MAX_CORPS_ERREUR_OCTETS, "http_error");
      } catch (error) {
        if (error instanceof McpError) throw this.erreurHttp(response.status, "");
        throw this.traduireEchec(error, delai);
      }
      throw this.erreurHttp(response.status, texte);
    }

    // ⚠️ Une notification n'a PAS de réponse (202 + corps vide, ou 200/204 vide).
    if (options.notification) {
      try {
        await this.lireCorps(response, MAX_CORPS_ERREUR_OCTETS, "response_too_large");
      } catch (error) {
        throw this.traduireEchec(error, delai);
      }
      return undefined;
    }

    let texte: string;
    try {
      texte = await this.lireCorps(response, this.maxReponseOctets, "response_too_large");
    } catch (error) {
      throw this.traduireEchec(error, delai);
    }

    if (texte.trim() === "") {
      throw new McpError(
        "invalid_response",
        `Le serveur MCP a répondu ${response.status} sans corps pour « ${methode} » ` +
          `(une requête JSON-RPC attend un résultat) sur ${this.url}.`,
        { status: response.status },
      );
    }

    let decode: unknown;
    try {
      decode = JSON.parse(texte);
    } catch {
      throw new McpError(
        "response_not_json",
        `${MCP_ERROR_MESSAGES["response_not_json"]} (${response.status}, ` +
          `${texte.slice(0, 120).trim()}…) sur ${this.url}.`,
        { status: response.status },
      );
    }
    if (decode === null || typeof decode !== "object" || Array.isArray(decode)) {
      throw new McpError(
        "invalid_response",
        `${MCP_ERROR_MESSAGES["invalid_response"]} (objet JSON attendu) sur ${this.url}.`,
        { status: response.status },
      );
    }
    const reponse = decode as McpReponseJsonRpc;
    const erreur = reponse.error;
    if (erreur !== undefined && erreur !== null) {
      if (typeof erreur !== "object" || Array.isArray(erreur)) {
        throw new McpError(
          "invalid_response",
          `${MCP_ERROR_MESSAGES["invalid_response"]} (champ « error » illisible) sur ` +
            `${this.url}.`,
          { status: response.status },
        );
      }
      throw this.erreurJsonRpc(erreur.code, erreur.message, erreur.data, response.status);
    }
    if (!("result" in reponse)) {
      throw new McpError(
        "invalid_response",
        `${MCP_ERROR_MESSAGES["invalid_response"]} (ni « result » ni « error ») sur ` +
          `${this.url}.`,
        { status: response.status },
      );
    }
    return reponse.result;
  }

  /** Traduit une erreur JSON-RPC en erreur typée (code + message français). */
  private erreurJsonRpc(
    code: number | undefined,
    message: string | undefined,
    data: unknown,
    statut: number | undefined,
  ): McpError {
    const codeRpc = typeof code === "number" ? code : undefined;
    const codeErreur: McpErrorCode =
      codeRpc === -32601
        ? "method_not_found"
        : codeRpc === -32602
          ? "invalid_params"
          : codeRpc === -32603
            ? "internal_error"
            : "rpc_error";
    // Le texte du serveur est BORNÉ et MASQUÉ (il pourrait recopier un jeton).
    const serveur = masquerJeton(String(message ?? "").slice(0, 2_000), this.jeton);
    const details =
      data === undefined
        ? ""
        : ` Détails : ${masquerJeton(JSON.stringify(data) ?? "", this.jeton).slice(0, 500)}`;
    const suffixe = (codeRpc !== undefined ? ` [JSON-RPC ${codeRpc}]` : "") + ".";
    const corps =
      serveur === ""
        ? `${MCP_ERROR_MESSAGES[codeErreur]}${suffixe}`
        : `${MCP_ERROR_MESSAGES[codeErreur]}${suffixe} Message du serveur : ${serveur}.${details}`;
    return new McpError(codeErreur, corps, {
      status: statut,
      serverMessage: serveur === "" ? undefined : serveur,
      rpcCode: codeRpc,
    });
  }

  async initialize(): Promise<McpInitialisation> {
    const resultat = await this.poster(
      "initialize",
      {
        protocolVersion: this.versionDemandee,
        capabilities: {},
        clientInfo: { name: NOM_CLIENT_MCP, version: VERSION_CLIENT_MCP },
      },
      { notification: false, envoyerVersion: false },
    );
    const init = interpreterInitialisation(resultat, this.url);
    // ⚠️ La version NÉGOCIÉE est celle du serveur (écho ou imposition) : c'est
    // elle qui partira dans `MCP-Protocol-Version`.
    this.versionNegoctee = init.protocolVersion;
    // Notification obligatoire du handshake : réponse 202 SANS CORPS.
    await this.poster(
      "notifications/initialized",
      undefined,
      { notification: true, envoyerVersion: true },
    );
    return init;
  }

  async ping(): Promise<void> {
    // ⚠️ `ping` ne porte aucun paramètre (le serveur répond `{}`), et reste
    // utilisable AVANT `initialize` : c'est la sonde de joignabilité.
    const resultat = await this.poster("ping", undefined, {
      notification: false,
      envoyerVersion: this.versionNegoctee !== undefined,
    });
    if (resultat !== null && typeof resultat === "object" && Array.isArray(resultat)) {
      throw new McpError(
        "invalid_response",
        `${MCP_ERROR_MESSAGES["invalid_response"]} (résultat de « ping » inattendu) sur ` +
          `${this.url}.`,
      );
    }
  }

  async listerOutils(): Promise<McpOutil[]> {
    this.exigerInitialisation("tools/list");
    const outils: McpOutil[] = [];
    const vus = new Set<string>();
    let curseur: string | undefined;
    for (let page = 0; page < MAX_PAGES_OUTILS; page += 1) {
      const params = curseur === undefined ? undefined : { cursor: curseur };
      const resultat = await this.poster("tools/list", params, {
        notification: false,
        envoyerVersion: true,
      });
      if (resultat === null || typeof resultat !== "object" || Array.isArray(resultat)) {
        throw new McpError(
          "invalid_response",
          `${MCP_ERROR_MESSAGES["invalid_response"]} (résultat de « tools/list » inattendu) sur ` +
            `${this.url}.`,
        );
      }
      const liste = (resultat as Record<string, unknown>).tools;
      if (!Array.isArray(liste)) {
        throw new McpError(
          "invalid_response",
          `${MCP_ERROR_MESSAGES["invalid_response"]} (champ « tools » absent de la réponse de ` +
            `« tools/list ») sur ${this.url}.`,
        );
      }
      for (const entree of liste) outils.push(interpreterOutil(entree, this.url));
      // ⚠️ Un serveur sans état ne pagine pas : le curseur n'est suivi que s'il
      // est RÉELLEMENT renvoyé, et jamais plus de MAX_PAGES_OUTILS fois.
      const suivant = (resultat as Record<string, unknown>).nextCursor;
      if (typeof suivant !== "string" || suivant.trim() === "" || vus.has(suivant)) break;
      vus.add(suivant);
      curseur = suivant;
      if (page === MAX_PAGES_OUTILS - 1) {
        throw new McpError(
          "invalid_response",
          `« tools/list » ne se termine pas (plus de ${MAX_PAGES_OUTILS} pages) sur ${this.url}.`,
        );
      }
    }
    return outils;
  }

  async appelerOutil(nom: string, args?: Record<string, unknown>): Promise<McpResultatAppel> {
    this.exigerInitialisation("tools/call");
    const nomOutil = String(nom ?? "").trim();
    if (nomOutil === "") {
      throw new McpError(
        "invalid_request",
        "Nom d'outil MCP vide : « tools/call » exige le nom de l'outil à appeler.",
      );
    }
    const resultat = await this.poster(
      "tools/call",
      { name: nomOutil, arguments: args ?? {} },
      { notification: false, envoyerVersion: true },
    );
    return interpreterResultatAppel(resultat, nomOutil, this.url);
  }

  private exigerInitialisation(methode: string): void {
    if (this.versionNegoctee !== undefined) return;
    throw new McpError(
      "not_initialized",
      `${MCP_ERROR_MESSAGES["not_initialized"]} (« ${methode} » appelé avant ` +
        `« initialize » sur ${this.url}).`,
    );
  }
}

/**
 * Crée le client MCP d'UN serveur déclaré.
 *
 * ⚠️ Le jeton est EXIGÉ non vide et l'URL validée ICI : une configuration
 * incomplète échoue immédiatement, jamais au milieu d'un tour.
 */
export function creerClientMcp(options: OptionsClientMcp): ClientMcp {
  return new ClientMcpHttp(options);
}

/** Valide le résultat de `initialize` et en extrait la négociation. */
function interpreterInitialisation(resultat: unknown, url: string): McpInitialisation {
  if (resultat === null || typeof resultat !== "object" || Array.isArray(resultat)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (résultat de « initialize » inattendu) sur ${url}.`,
    );
  }
  const racine = resultat as Record<string, unknown>;
  const version = racine.protocolVersion;
  if (typeof version !== "string" || version.trim() === "") {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (« initialize » sans « protocolVersion ») sur ` +
        `${url}.`,
    );
  }
  const capacites = racine.capabilities;
  if (capacites === null || typeof capacites !== "object" || Array.isArray(capacites)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (« initialize » sans « capabilities ») sur ` +
        `${url}.`,
    );
  }
  const info = racine.serverInfo;
  if (info === null || typeof info !== "object" || Array.isArray(info)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (« initialize » sans « serverInfo ») sur ` +
        `${url}.`,
    );
  }
  const infoBrute = info as Record<string, unknown>;
  const nomServeur = infoBrute.name;
  if (typeof nomServeur !== "string" || nomServeur.trim() === "") {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (« initialize » sans « serverInfo.name ») sur ` +
        `${url}.`,
    );
  }
  const versionServeur = infoBrute.version;
  if (typeof versionServeur !== "string" || versionServeur.trim() === "") {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (« initialize » sans « serverInfo.version ») ` +
        `sur ${url}.`,
    );
  }
  const titre = infoBrute.title;
  const instructions = racine.instructions;
  const serverInfo: McpInfoServeur = {
    name: nomServeur,
    version: versionServeur,
    ...(typeof titre === "string" ? { title: titre } : {}),
  };
  return {
    protocolVersion: version.trim(),
    capabilities: capacites as Record<string, unknown>,
    serverInfo,
    ...(typeof instructions === "string" ? { instructions } : {}),
    brut: resultat,
  };
}

/** Valide une entrée de `tools/list`. */
function interpreterOutil(entree: unknown, url: string): McpOutil {
  if (entree === null || typeof entree !== "object" || Array.isArray(entree)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (entrée d'outil illisible dans « tools/list ») ` +
        `sur ${url}.`,
    );
  }
  const brute = entree as Record<string, unknown>;
  const nom = brute.name;
  if (typeof nom !== "string" || nom.trim() === "") {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (outil sans « name » dans « tools/list ») sur ` +
        `${url}.`,
    );
  }
  const description = typeof brute.description === "string" ? brute.description : "";
  const schema = brute.inputSchema;
  return {
    name: nom.trim(),
    description,
    // ⚠️ Un schéma absent n'est pas inventé : on garde un objet vide (aucune
    // argument annoncé), ce que le serveur fait lui-même quand il n'en a pas.
    inputSchema:
      schema !== null && typeof schema === "object" && !Array.isArray(schema)
        ? (schema as Record<string, unknown>)
        : {},
  };
}

/** Valide le résultat de `tools/call` — RENDU TEL QUEL, jamais transformé. */
function interpreterResultatAppel(
  resultat: unknown,
  nomOutil: string,
  url: string,
): McpResultatAppel {
  if (resultat === null || typeof resultat !== "object" || Array.isArray(resultat)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (résultat de « tools/call » inattendu pour ` +
        `« ${nomOutil} ») sur ${url}.`,
    );
  }
  const racine = resultat as Record<string, unknown>;
  const contenu = racine.content;
  if (!Array.isArray(contenu)) {
    throw new McpError(
      "invalid_response",
      `${MCP_ERROR_MESSAGES["invalid_response"]} (champ « content » absent du résultat de ` +
        `« ${nomOutil} ») sur ${url}.`,
    );
  }
  const elements: McpContenuOutil[] = [];
  for (const element of contenu) {
    if (element === null || typeof element !== "object" || Array.isArray(element)) {
      throw new McpError(
        "invalid_response",
        `${MCP_ERROR_MESSAGES["invalid_response"]} (élément de « content » illisible pour ` +
          `« ${nomOutil} ») sur ${url}.`,
      );
    }
    const brut = element as Record<string, unknown>;
    if (typeof brut.type !== "string" || brut.type.trim() === "") {
      throw new McpError(
        "invalid_response",
        `${MCP_ERROR_MESSAGES["invalid_response"]} (élément de « content » sans « type » pour ` +
          `« ${nomOutil} ») sur ${url}.`,
      );
    }
    elements.push(brut as McpContenuOutil);
  }
  // ⚠️ `isError: true` n'est PAS une exception : c'est un résultat à remonter.
  return {
    content: elements,
    isError: racine.isError === true,
    brut: resultat,
  };
}
