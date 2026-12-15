/**
 * Client MCP (Streamable HTTP, JSON-RPC 2.0) — TYPES et ERREURS (lot 1).
 *
 * ⚠️ AUCUN import du SDK Pi ni de `typebox`, aucune dépendance HTTP : ce module
 * ne décrit que le VOCABULAIRE du transport. Le client vit dans `client.ts`.
 *
 * ⚠️ Les codes d'erreur portent la cause RÉELLEMENT observée (statut HTTP, code
 * JSON-RPC, code réseau). Aucune cause n'est inventée : chaque code a un message
 * français par défaut (`MCP_ERROR_MESSAGES`), précisé par le client avec ce qui
 * a été vu (statut, message du serveur borné).
 *
 * ⚠️ Un jeton de serveur MCP (`YUKI_MCP_<BOT>__<SERVEUR>`) n'apparaît JAMAIS
 * dans un message d'erreur : le client masque toute occurrence d'un texte venu
 * du serveur avant de le recopier (voir `masquerSecret` dans `client.ts`).
 */

/**
 * Codes d'échec du transport MCP. Chacun correspond à une OBSERVATION
 * différente :
 *  - `not_configured` : URL ou jeton absent ;
 *  - `invalid_url` : URL refusée AVANT tout appel (schéma, forme) ;
 *  - `not_initialized` : `tools/list` / `tools/call` avant `initialize` ;
 *  - `invalid_request` : requête refusée AVANT l'envoi (nom vide, corps non
 *    sérialisable en JSON) ;
 *  - `request_too_large` : corps de requête au-delà du plafond (jamais envoyé) ;
 *  - `unauthorized` : HTTP 401 (jeton refusé ou absent côté serveur) ;
 *  - `forbidden` : HTTP 403 (accès refusé : `Origin` étranger, hôte non admis) ;
 *  - `protocol_version_refused` : HTTP 400 (en-tête `MCP-Protocol-Version`
 *    annoncé non supporté) ;
 *  - `payload_too_large` : HTTP 413 (corps de requête trop volumineux côté
 *    serveur) ;
 *  - `server_unavailable` : HTTP 503 (serveur MCP désactivé / mode inactif) ;
 *  - `http_error` : tout autre statut HTTP d'échec ;
 *  - `method_not_found` : JSON-RPC `-32601` (méthode inconnue) ;
 *  - `invalid_params` : JSON-RPC `-32602` (outil inconnu, arguments invalides) ;
 *  - `internal_error` : JSON-RPC `-32603` (erreur interne du serveur) ;
 *  - `rpc_error` : tout autre code d'erreur JSON-RPC ;
 *  - `timeout` : délai de la requête dépassé (`AbortSignal.timeout`) ;
 *  - `cancelled` : annulation demandée par l'appelant ;
 *  - `unreachable` : connexion impossible (refusée, DNS, réseau, TLS) ;
 *  - `response_not_json` : corps de réponse illisible (pas du JSON) ;
 *  - `invalid_response` : JSON reçu mais hors du format JSON-RPC / MCP attendu ;
 *  - `response_too_large` : corps de réponse au-delà du plafond de lecture.
 */
export type McpErrorCode =
  | "not_configured"
  | "invalid_url"
  | "not_initialized"
  | "invalid_request"
  | "request_too_large"
  | "unauthorized"
  | "forbidden"
  | "protocol_version_refused"
  | "payload_too_large"
  | "server_unavailable"
  | "http_error"
  | "method_not_found"
  | "invalid_params"
  | "internal_error"
  | "rpc_error"
  | "timeout"
  | "cancelled"
  | "unreachable"
  | "response_not_json"
  | "invalid_response"
  | "response_too_large";

/** Message français par défaut, associé à chaque code (jamais une cause inventée). */
export const MCP_ERROR_MESSAGES: Readonly<Record<McpErrorCode, string>> = {
  not_configured:
    "Serveur MCP non configuré : l'URL du serveur et son jeton sont obligatoires.",
  invalid_url:
    "L'URL du serveur MCP est invalide : une URL complète http:// ou https:// est " +
    "attendue (ex. http://127.0.0.1:8188/mcp).",
  not_initialized:
    "Le client MCP n'a pas été initialisé : `initialize` doit réussir avant " +
    "`tools/list` ou `tools/call`.",
  invalid_request: "Requête MCP invalide (nom d'outil vide ou arguments non sérialisables).",
  request_too_large:
    "La requête MCP dépasse le plafond de taille : elle n'a pas été envoyée.",
  unauthorized:
    "Le serveur MCP a refusé le jeton (HTTP 401) : vérifiez le jeton du coffre " +
    "(YUKI_MCP_<BOT>__<SERVEUR>).",
  forbidden:
    "Le serveur MCP a refusé l'accès (HTTP 403) : Origin non autorisée ou hôte non " +
    "admis par le serveur.",
  protocol_version_refused:
    "Le serveur MCP a refusé la version de protocole annoncée (HTTP 400 : en-tête " +
    "MCP-Protocol-Version non supportée).",
  payload_too_large:
    "Le serveur MCP a refusé le corps de la requête : trop volumineux (HTTP 413).",
  server_unavailable:
    "Le serveur MCP est INDISPONIBLE (HTTP 503) : serveur MCP désactivé ou mode " +
    "companion inactif côté serveur.",
  http_error: "Le serveur MCP a répondu un statut d'erreur.",
  method_not_found:
    "Le serveur MCP ne connaît pas la méthode demandée (JSON-RPC -32601).",
  invalid_params:
    "Le serveur MCP a refusé les paramètres (JSON-RPC -32602) : outil inconnu, non " +
    "autorisé par ses permissions, ou arguments invalides.",
  internal_error: "Le serveur MCP a signalé une erreur interne (JSON-RPC -32603).",
  rpc_error: "Le serveur MCP a répondu une erreur JSON-RPC.",
  timeout: "Le serveur MCP n'a pas répondu dans le délai imparti.",
  cancelled: "L'appel au serveur MCP a été annulé.",
  unreachable: "Le serveur MCP est INJOIGNABLE depuis Yuki.",
  response_not_json: "Le serveur MCP a répondu un corps qui n'est pas du JSON.",
  invalid_response: "La réponse du serveur MCP n'est pas au format JSON-RPC 2.0 attendu.",
  response_too_large: "La réponse du serveur MCP dépasse le plafond de lecture.",
};

/** Erreur du transport MCP : code stable + contexte observé (jamais le jeton). */
export class McpError extends Error {
  override readonly name = "McpError";
  readonly code: McpErrorCode;
  /** Statut HTTP réellement reçu (si une réponse a eu lieu). */
  readonly status: number | undefined;
  /** Message brut du serveur (borné et masqué), jamais réinventé. */
  readonly serverMessage: string | undefined;
  /** Code JSON-RPC reçu dans `error.code` (si le serveur en a renvoyé un). */
  readonly rpcCode: number | undefined;
  /** Code système Node (`ECONNREFUSED`, `ENOTFOUND`…) ou d'API (`TimeoutError`). */
  readonly causeCode: string | undefined;

  constructor(
    code: McpErrorCode,
    message?: string,
    options: {
      status?: number;
      serverMessage?: string;
      rpcCode?: number;
      causeCode?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message ?? MCP_ERROR_MESSAGES[code], options.cause !== undefined ? { cause: options.cause } : {});
    this.code = code;
    this.status = options.status;
    this.serverMessage = options.serverMessage;
    this.rpcCode = options.rpcCode;
    this.causeCode = options.causeCode;
  }
}

/** Vrai si l'erreur est une erreur MCP connue (message déjà en français). */
export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError;
}

/** Requête JSON-RPC 2.0 envoyée au serveur (`id` absent ⇒ notification). */
export interface McpRequeteJsonRpc {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: unknown;
}

/** Erreur JSON-RPC 2.0 renvoyée par le serveur. */
export interface McpErreurJsonRpc {
  code: number;
  message: string;
  data?: unknown;
}

/** Réponse JSON-RPC 2.0 (succès ou erreur) telle que reçue du serveur. */
export interface McpReponseJsonRpc {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: McpErreurJsonRpc;
}

/** Identité déclarée par le serveur dans `initialize` (`serverInfo`). */
export interface McpInfoServeur {
  name: string;
  version: string;
  title?: string;
}

/** Résultat de `initialize` : version négociée + capacités déclarées. */
export interface McpInitialisation {
  /** Version de protocole NÉGOCIÉE (renvoyée par le serveur) : elle part en en-tête. */
  protocolVersion: string;
  /** Capacités déclarées par le serveur (ex. `{ tools: { listChanged: false } }`). */
  capabilities: Record<string, unknown>;
  serverInfo: McpInfoServeur;
  /** Consigne libre du serveur (facultative). */
  instructions?: string;
  /** Résultat brut, tel que reçu (aucune donnée perdue). */
  brut: unknown;
}

/** Outil exposé par un serveur MCP (`tools/list`). */
export interface McpOutil {
  /** Nom BRUT côté serveur (ex. `server_info`) — le préfixe `mcp_<serveur>_` est posé par `noms.ts`. */
  name: string;
  description: string;
  /** Schéma JSON des arguments (objet). */
  inputSchema: Record<string, unknown>;
}

/** Élément de contenu d'un résultat d'outil (`content[]`). */
export interface McpContenuOutil {
  type: string;
  text?: string;
  /** Autres champs propres au type de contenu (image, ressource…), conservés tels quels. */
  [cle: string]: unknown;
}

/**
 * Résultat de `tools/call`, rendu TEL QUEL.
 *
 * ⚠️ `isError: true` n'est PAS une erreur d'exception : c'est un résultat que
 * l'agent doit lire (l'outil a échoué côté serveur, il le dit dans son texte).
 */
export interface McpResultatAppel {
  content: McpContenuOutil[];
  isError: boolean;
  /** Résultat brut, tel que reçu (aucune donnée perdue). */
  brut: unknown;
}
