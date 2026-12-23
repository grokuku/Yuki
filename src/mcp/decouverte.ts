/**
 * DÉCOUVERTE DES OUTILS MCP AU DÉMARRAGE (lot 3) — *module PUR* : aucun import
 * du SDK Pi ni de `typebox`, aucun accès disque (le jeton arrive par une
 * fonction `lireJeton` injectée).
 *
 * ⚠️ CE QUE CE MODULE FAIT, ET RIEN DE PLUS :
 *
 *  1. pour CHAQUE serveur déclaré par un bot (`mcp.serveurs`, portée `bot`),
 *     lire le jeton au coffre (`YUKI_MCP_<BOT>__<SERVEUR>`, `jetons.ts`), créer
 *     le client (`client.ts`), faire `initialize` + `tools/list` ;
 *  2. fabriquer la DESCRIPTION des outils exposés au modèle
 *     (`mcp_<serveur>_<outil>`, `noms.ts`) — nom, description et `inputSchema`
 *     du serveur, repris TELS QUELS ;
 *  3. rendre un ÉTAT par serveur (succès, outils, ou cause d'échec RÉELLE).
 *
 * ⚠️ UN SERVEUR INJOIGNABLE N'EMPÊCHE JAMAIS LE DÉMARRAGE : chaque serveur est
 * traité indépendamment, en PARALLÈLE, et tout échec (jeton absent, URL
 * invalide, 401, 503, réseau, délai) devient une entrée d'`etat` + une ligne de
 * journal. Les outils des serveurs qui répondent sont rendus quand même.
 *
 * ⚠️ DÉCOUVERTE = DÉMARRAGE SEULEMENT. Aucun appel réseau n'est refait pendant
 * un tour : le service rendu porte les clients DÉJÀ initialisés et les outils
 * déjà nommés. C'est ce qui rend l'allowlist du bot FIGÉE (le SDK fige de toute
 * façon ses définitions à l'ouverture de la session).
 *
 * ⚠️ DEUX DÉLAIS, ET LEUR RAISON :
 *  - `DELAI_DECOUVERTE_MCP_MS` (15 s) borne la DÉCOUVERTE : un serveur qui
 *    accepte la connexion sans répondre ne doit pas retarder le démarrage du
 *    bot de 2 minutes ;
 *  - `DELAI_APPEL_OUTIL_MCP_MS` (150 s) borne un APPEL D'OUTIL : le plafond
 *    absolu côté serveur est 120 s (`aih/mcp_shell.py`, `DELAI_PLATEFOND`), donc
 *    la borne client doit le couvrir avec une marge — sinon un `shell_run` de
 *    120 s serait coupé côté Yuki avant la réponse du serveur.
 *    `BORNE_OUTIL_MCP_SECONDES` est la même valeur en secondes : c'est elle que
 *    déclare `longRunningTool` (`src/llm/tool-policy.ts`) pour les outils `mcp_*`.
 *
 * ⚠️ LOT 4 — OBSERVABILITÉ :
 *  - CHAQUE appel d'outil journalise `mcp.outil.appel` avec le serveur, l'outil,
 *    la DURÉE (`duree_ms`) et le verdict (`ok`) — jamais le jeton, jamais les
 *    arguments (une valeur d'argument peut être un secret d'utilisateur). Le nom
 *    d'outil exposé (`mcp_<serveur>_<outil>`) étant un SLUG, il ne permet PAS de
 *    retrouver le serveur et l'outil à coup sûr : c'est ici, où les deux sont
 *    connus, que l'événement est émis (`assemblerService` → `appeler`) ;
 *  - `testerServeurMcp` sonde UN serveur déclaré à la demande (`initialize` +
 *    `tools/list`) pour le bouton « Tester » : même code que la découverte, mais
 *    sans lire ni écrire l'état du host, et borné par le même délai.
 */

import { creerClientMcp, type ClientMcp, type OptionsClientMcp } from "./client.js";
import { consigneAgentMcp, descriptionAgentMcp, type AgentMcpDedie } from "./agent-dedie.js";
import { nomAgentMcp, nomOutilMcp } from "./noms.js";
import { nomSecretMcp } from "./jetons.js";
import {
  isMcpError,
  McpError,
  type McpErrorCode,
  type McpOutil,
  type McpResultatAppel,
} from "./types.js";

/** Délai (ms) de la DÉCOUVERTE d'un serveur (`initialize` + `tools/list`). */
export const DELAI_DECOUVERTE_MCP_MS = 15_000;

/** Délai (ms) d'UN appel d'outil (`tools/call`), marge au-dessus des 120 s du serveur. */
export const DELAI_APPEL_OUTIL_MCP_MS = 150_000;

/** Borne DÉCLARÉE d'un outil MCP, en secondes (plafond serveur 120 s + marge). */
export const BORNE_OUTIL_MCP_SECONDES = 150;

/** Serveur MCP tel que DÉCLARÉ par un bot (`mcp.serveurs`, `src/config/schema.ts`). */
export interface ServeurMcpDeclare {
  /** Identifiant du serveur (`[a-z0-9-]`) : entre dans le nom d'outil ET du secret. */
  readonly nom: string;
  /** URL complète de l'endpoint (`http://…/mcp`). */
  readonly url: string;
  /**
   * Case « via un agent dédié » de CE serveur (défaut : `false`).
   *
   * ⚠️ `false` ⇒ comportement du lot 3 : les N outils du serveur sont exposés
   * directement (`mcp_<serveur>_<outil>`).
   * `true` ⇒ le bot ne voit QUE l'outil unique `agent_mcp_<serveur>` ; les N
   * outils sont exécutés par un sous-agent dédié (worker lourd).
   *
   * ⚠️ Optionnel dans le TYPE pour ne pas casser les appelants qui ne posent
   * qu'un serveur (tests, sondages) : `undefined` vaut `false`, et
   * `lireServeursMcp` pose TOUJOURS un booléen.
   */
  readonly agentDedie?: boolean;
}

/** Outil MCP DÉCOUVERT, prêt à être exposé au modèle. */
export interface OutilMcpExpose {
  /** Nom EXPOSÉ au modèle : `mcp_<serveur>_<outil>` (`noms.ts`). */
  readonly nom: string;
  /** Nom du serveur TEL QUE DÉCLARÉ (clé de routage de `tools/call`). */
  readonly serveur: string;
  /** Nom BRUT de l'outil côté serveur (jamais le nom exposé). */
  readonly outil: string;
  /** Description du serveur, reprise TELLE QUELLE (jamais réécrite). */
  readonly description: string;
  /** Schéma JSON des arguments, repris TEL QUEL (`inputSchema`). */
  readonly inputSchema: Record<string, unknown>;
}

/** État de la découverte d'UN serveur (succès ou cause RÉELLE de l'échec). */
export interface EtatServeurMcp {
  readonly nom: string;
  readonly url: string;
  /** Vrai si la case « via un agent dédié » était cochée pour ce serveur. */
  readonly agentDedie: boolean;
  /** Vrai si `initialize` ET `tools/list` ont réussi. */
  readonly ok: boolean;
  /**
   * Noms EXPOSÉS (`mcp_…`) annoncés par ce serveur (vide si échec ; VIDE AUSSI
   * quand un agent dédié porte ce serveur — ils ne sont alors pas exposés au bot,
   * l'outil unique l'est : `agentDedie` le dit).
   */
  readonly outils: readonly string[];
  /** Code d'échec (`McpError.code`), absent en cas de succès. */
  readonly code?: McpErrorCode;
  /** Message lisible de l'échec (jamais le jeton), absent en cas de succès. */
  readonly erreur?: string;
}

/** Port des outils MCP, tel que la façade du host l'attend (`src/pi/types.ts`). */
export interface PortOutilsMcp {
  /** Outils découverts au démarrage de l'host (liste FIGÉE). */
  readonly outils: readonly OutilMcpExpose[];
  /**
   * `tools/call` sur le serveur DÉCLARÉ `serveur` pour l'outil BRUT `outil`.
   *
   * ⚠️ `isError: true` n'est PAS une exception : le résultat est rendu tel quel.
   * Une erreur de TRANSPORT (délai, 401, 503, réseau) LÈVE une `McpError` dont
   * le message est lisible par l'agent.
   */
  appeler(
    serveur: string,
    outil: string,
    args?: Record<string, unknown>,
  ): Promise<McpResultatAppel>;
}

/** Service MCP d'UN bot : le port des outils + l'état de la découverte. */
export interface ServiceMcp extends PortOutilsMcp {
  /** État par serveur DÉCLARÉ, dans l'ordre de déclaration. */
  readonly etat: readonly EtatServeurMcp[];
  /**
   * AGENTS DÉDIÉS (case `agentDedie` cochée) : un par serveur déclaré ainsi ET
   * découvert avec succès. Leurs N outils ne sont PAS dans `outils` : seul
   * l'outil unique `agent_mcp_<serveur>` (décrit ici) est exposé au bot.
   */
  readonly agentsDedies: readonly AgentMcpDedie[];
}

/** Journal minimal attendu (le `Logger` de l'application le satisfait). */
export interface JournalMcp {
  debug?(message: string, fields?: Record<string, unknown>): void;
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

/** Message lisible d'une erreur inconnue (jamais un objet `[object Object]`). */
function messageDe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Serveurs MCP déclarés, lus depuis la valeur de configuration `mcp.serveurs`.
 *
 * ⚠️ Lecture TOLÉRANTE (comme `lireFournisseurs`, `src/config/runtime.ts`) :
 * un store à moitié écrit ne doit jamais empêcher le démarrage. Une entrée sans
 * `nom` OU sans `url` est IGNORÉE (elle n'a ni identité ni destination) — elle
 * ne peut pas figurer dans l'état, faute de nom à lui donner ; l'écriture, elle,
 * est validée strictement par le schéma.
 */
export function lireServeursMcp(brut: unknown): ServeurMcpDeclare[] {
  let valeur: unknown = brut;
  if (typeof valeur === "string") {
    if (valeur.trim() === "") return [];
    try {
      valeur = JSON.parse(valeur);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(valeur)) return [];
  const serveurs: ServeurMcpDeclare[] = [];
  for (const entree of valeur) {
    if (!entree || typeof entree !== "object" || Array.isArray(entree)) continue;
    const objet = entree as Record<string, unknown>;
    const nom = typeof objet.nom === "string" ? objet.nom.trim() : "";
    const url = typeof objet.url === "string" ? objet.url.trim() : "";
    if (nom === "" || url === "") continue;
    // ⚠️ La case est lue ICI, et nulle part ailleurs : tout booléen non `true`
    // (absent, `false`, valeur d'un store à moitié écrit) vaut « décochée ».
    serveurs.push({ nom, url, agentDedie: objet.agentDedie === true });
  }
  return serveurs;
}

/** Options de `decouvrirOutilsMcp` (tout est injectable : aucun accès réseau en test). */
export interface OptionsDecouverteMcp {
  /** Bot PROPRIÉTAIRE (le nom du secret en dépend : `YUKI_MCP_<BOT>__<SERVEUR>`). */
  readonly botId: string;
  readonly serveurs: readonly ServeurMcpDeclare[];
  /** Lecture du COFFRE par nom de secret (`undefined` si absent). */
  readonly lireJeton: (nomSecret: string) => string | undefined;
  /** Fabrique de client (défaut : `creerClientMcp`). Injectable pour les tests. */
  readonly creerClient?: (options: OptionsClientMcp) => ClientMcp;
  /** `fetch` transmis au client (tests). */
  readonly fetchImpl?: typeof fetch;
  readonly logger?: JournalMcp;
  /** Délai de la découverte (défaut : `DELAI_DECOUVERTE_MCP_MS`). */
  readonly delaiDecouverteMs?: number;
  /** Délai d'un appel d'outil (défaut : `DELAI_APPEL_OUTIL_MCP_MS`). */
  readonly delaiAppelMs?: number;
}

/** Résultat interne de la découverte d'UN serveur. */
interface ResultatServeur {
  readonly etat: EtatServeurMcp;
  readonly outils: readonly OutilMcpExpose[];
  readonly client?: ClientMcp;
  /** Vrai si `initialize` a abouti : le serveur a RÉPONDU le protocole MCP. */
  readonly joignable: boolean;
}
/**
 * Sondage d'UN serveur : jeton → client → `initialize` → `tools/list`, le tout
 * borné par un minuteur PROPRE.
 *
 * ⚠️ UN SEUL CODE POUR LES DEUX USAGES (`decouvrirOutilsMcp` au démarrage et
 * `testerServeurMcp` à la demande) : les deux doivent lire le coffre, refuser un
 * jeton absent, borner la durée et masquer le jeton EXACTEMENT de la même façon —
 * deux implémentations divergeraient au premier correctif.
 */
interface OptionsSondageServeur {
  readonly botId: string;
  readonly nom: string;
  readonly url: string;
  /** Case « via un agent dédié » du serveur sondé (reportée dans l'`etat`). */
  readonly agentDedie: boolean;
  readonly lireJeton: (nomSecret: string) => string | undefined;
  readonly creerClient: (options: OptionsClientMcp) => ClientMcp;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: JournalMcp;
  readonly delaiDecouverteMs: number;
  readonly delaiAppelMs: number;
  /** Nom de l'événement de SUCCÈS (`mcp.decouverte`, `mcp.test`). */
  readonly evenementSucces: string;
  /** Nom de l'événement d'ÉCHEC (`mcp.decouverte.echec`, `mcp.test.echec`). */
  readonly evenementEchec: string;
}

/**
 * Message d'un jeton ABSENT du coffre : il NOMME le secret à créer (un échec
 * muet laisserait chercher pourquoi le serveur n'est jamais contacté).
 */
function messageJetonAbsent(nomSecret: string): string {
  return (
    `Aucun jeton dans le coffre pour ce serveur MCP : renseignez le secret ` +
    `« ${nomSecret} » (onglet « MCP » de la page du bot). Le serveur n'a pas été contacté.`
  );
}

/**
 * Découvre les outils de TOUS les serveurs déclarés d'UN bot.
 *
 * ⚠️ Ne LÈVE JAMAIS pour un serveur en échec : chaque échec devient une entrée
 * d'`etat` (avec son code et son message) et une ligne de journal. La promesse
 * ne rejette que si l'appelant fournit des options inutilisables (jamais le cas
 * du câblage).
 */
export async function decouvrirOutilsMcp(
  options: OptionsDecouverteMcp,
): Promise<ServiceMcp> {
  const creer = options.creerClient ?? creerClientMcp;
  const delaiAppelMs = Math.max(1, Math.trunc(options.delaiAppelMs ?? DELAI_APPEL_OUTIL_MCP_MS));
  const delaiDecouverteMs = Math.max(
    1,
    Math.trunc(options.delaiDecouverteMs ?? DELAI_DECOUVERTE_MCP_MS),
  );

  const decouvrirUn = (serveur: ServeurMcpDeclare): Promise<ResultatServeur> =>
    sonderServeur({
      botId: options.botId,
      nom: serveur.nom.trim(),
      url: serveur.url.trim(),
      agentDedie: serveur.agentDedie === true,
      lireJeton: options.lireJeton,
      creerClient: creer,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      delaiDecouverteMs,
      delaiAppelMs,
      evenementSucces: "mcp.decouverte",
      evenementEchec: "mcp.decouverte.echec",
    });

  const resultats = await Promise.all(options.serveurs.map(decouvrirUn));
  return assemblerService(resultats, options.logger, options.botId);
}

/**
 * SONDAGE d'un serveur MCP : jeton du coffre → client → `initialize` →
 * `tools/list`. Ne LÈVE JAMAIS : tout échec devient une `EtatServeurMcp` avec sa
 * cause RÉELLE (et une ligne de journal sous `evenementEchec`).
 *
 * ⚠️ Le message d'échec est TOUJOURS lisible par l'utilisateur et ne contient
 * JAMAIS le jeton (le client le masque déjà ; le nom du secret, lui, est nommé).
 */
async function sonderServeur(options: OptionsSondageServeur): Promise<ResultatServeur> {
  const nom = options.nom;
  const url = options.url;
  const agentDedie = options.agentDedie === true;
  const echec = (code: McpErrorCode, erreur: string, joignable = false): ResultatServeur => {
    options.logger?.warn?.(options.evenementEchec, {
      bot: options.botId,
      serveur: nom,
      url,
      code,
      error: erreur,
    });
    return {
      etat: { nom, url, agentDedie, ok: false, outils: [], code, erreur },
      outils: [],
      joignable,
    };
  };

  // 1. Nom du secret : il peut être inutilisable (nom de serveur vide) — on le
  //    dit sans lever, comme tout autre échec.
  let nomSecret: string;
  try {
    nomSecret = nomSecretMcp(options.botId, nom);
  } catch (error) {
    return echec("not_configured", messageDe(error));
  }

  // 2. Jeton : sans lui, AUCUNE requête n'est émise (un `Bearer ` vide partirait
  //    en 401 et ferait croire à un refus du serveur).
  let jeton: string;
  try {
    jeton = String(options.lireJeton(nomSecret) ?? "").trim();
  } catch (error) {
    return echec("not_configured", messageDe(error));
  }
  if (jeton === "") return echec("not_configured", messageJetonAbsent(nomSecret));

  // 3. Client + sondage, bornés par un minuteur PROPRE (le client garde son
  //    délai d'APPEL : un `shell_run` de 120 s doit passer).
  const controleur = new AbortController();
  const minuteur = setTimeout(() => controleur.abort(), options.delaiDecouverteMs);
  let joignable = false;
  try {
    const client = options.creerClient({
      url,
      jeton,
      timeoutMs: options.delaiAppelMs,
      signal: controleur.signal,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    });
    await client.initialize();
    // ⚠️ Le serveur a RÉPONDU le protocole : c'est « joignable », même si la
    // liste d'outils échoue ensuite.
    joignable = true;
    const annonces: McpOutil[] = await client.listerOutils();
    clearTimeout(minuteur);

    const outils: OutilMcpExpose[] = [];
    for (const annonce of annonces) {
      outils.push({
        nom: nomOutilMcp(nom, annonce.name),
        serveur: nom,
        outil: annonce.name,
        description: annonce.description,
        inputSchema: annonce.inputSchema,
      });
    }
    options.logger?.info?.(options.evenementSucces, {
      bot: options.botId,
      serveur: nom,
      url,
      outils: outils.length,
    });
    return {
      etat: {
        nom,
        url,
        agentDedie,
        ok: true,
        outils: outils.map((outil) => outil.nom),
      },
      outils,
      client,
      joignable,
    };
  } catch (error) {
    clearTimeout(minuteur);
    // ⚠️ Le minuteur de DÉCOUVERTE a parlé : la cause est ce délai, pas une
    // annulation demandée par l'appelant (le client, lui, dira « cancelled »).
    if (controleur.signal.aborted) {
      return echec(
        "timeout",
        `Le serveur MCP n'a pas répondu en ${Math.round(options.delaiDecouverteMs / 1000)} s ` +
          `(découverte des outils) : ${url}.`,
        joignable,
      );
    }
    if (isMcpError(error)) return echec(error.code, error.message, joignable);
    return echec("unreachable", messageDe(error), joignable);
  }
}

/** Résultat d'un TEST de serveur MCP (route `POST /api/bots/<id>/mcp/test`). */
export interface ResultatTestServeurMcp {
  readonly nom: string;
  readonly url: string;
  /** Vrai si le serveur a RÉPONDU le protocole (`initialize` réussi). */
  readonly joignable: boolean;
  /** Vrai si `initialize` ET `tools/list` ont abouti. */
  readonly ok: boolean;
  /** Noms EXPOSÉS (`mcp_<serveur>_<outil>`) annoncés par ce serveur. */
  readonly outils: readonly string[];
  /** Nombre d'outils annoncés (0 en cas d'échec). */
  readonly nombre: number;
  /** Code d'échec (`McpError.code`), absent en cas de succès. */
  readonly code?: McpErrorCode;
  /** Message lisible de l'échec (JAMAIS le jeton), absent en cas de succès. */
  readonly erreur?: string;
}

/** Options de `testerServeurMcp` (tout est injectable : aucun réseau en test). */
export interface OptionsTestServeurMcp {
  readonly botId: string;
  readonly serveur: ServeurMcpDeclare;
  readonly lireJeton: (nomSecret: string) => string | undefined;
  readonly creerClient?: (options: OptionsClientMcp) => ClientMcp;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: JournalMcp;
  /** Délai du test (défaut : `DELAI_DECOUVERTE_MCP_MS`, le même que la découverte). */
  readonly delaiMs?: number;
}

/**
 * TESTE un serveur MCP déclaré : `initialize` + `tools/list`, à la demande.
 *
 * ⚠️ INDÉPENDANT DE L'ÉTAT DU HOST : ce test crée SON client à partir de l'URL
 * déclarée et du jeton du coffre — il ne lit ni ne modifie la découverte du
 * démarrage. Il fonctionne donc que le gateway ait ou non réussi à joindre ce
 * serveur, et sans redémarrer.
 *
 * ⚠️ Il n'exige PAS la capacité `mcp` : tester la joignabilité d'un serveur est
 * une VÉRIFICATION, pas l'ouverture des outils (la capacité reste la seule porte
 * des outils `mcp_*`, cf. `preparation.ts`).
 *
 * ⚠️ Borné par `delaiMs` (15 s par défaut) : un serveur muet ne pend pas l'UI.
 * Ne LÈVE JAMAIS et ne renvoie JAMAIS le jeton (le client le masque).
 */
export async function testerServeurMcp(
  options: OptionsTestServeurMcp,
): Promise<ResultatTestServeurMcp> {
  const delaiMs = Math.max(1, Math.trunc(options.delaiMs ?? DELAI_DECOUVERTE_MCP_MS));
  const resultat = await sonderServeur({
    botId: options.botId,
    nom: options.serveur.nom.trim(),
    url: options.serveur.url.trim(),
    agentDedie: options.serveur.agentDedie === true,
    lireJeton: options.lireJeton,
    creerClient: options.creerClient ?? creerClientMcp,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    delaiDecouverteMs: delaiMs,
    delaiAppelMs: DELAI_APPEL_OUTIL_MCP_MS,
    evenementSucces: "mcp.test",
    evenementEchec: "mcp.test.echec",
  });
  const etat = resultat.etat;
  return {
    nom: etat.nom,
    url: etat.url,
    joignable: resultat.joignable,
    ok: etat.ok,
    outils: [...etat.outils],
    nombre: etat.outils.length,
    ...(etat.code !== undefined ? { code: etat.code } : {}),
    ...(etat.erreur !== undefined ? { erreur: etat.erreur } : {}),
  };
}

/**
 * Assemble le service d'un bot à partir des résultats par serveur : ordre de
 * déclaration conservé, noms exposés DÉDOUBLONNÉS (un nom déjà pris est écarté
 * et SIGNALÉ — jamais deux définitions sous le même nom).
 */
function assemblerService(
  resultats: readonly ResultatServeur[],
  logger: JournalMcp | undefined,
  botId: string,
): ServiceMcp {
  const clients = new Map<string, ClientMcp>();
  const vus = new Map<string, string>();
  const outils: OutilMcpExpose[] = [];
  const etat: EtatServeurMcp[] = [];
  const agentsDedies: AgentMcpDedie[] = [];
  /** Noms d'outils UNIQUE des agents dédiés (collision = serveur écarté et dit). */
  const agentsVus = new Map<string, string>();

  for (const resultat of resultats) {
    if (resultat.client !== undefined && !clients.has(resultat.etat.nom)) {
      clients.set(resultat.etat.nom, resultat.client);
    }
    // ⚠️ CASE « VIA UN AGENT DÉDIÉ » (`agentDedie`) : le serveur n'expose PAS ses
    // N outils au bot. Seul l'outil unique `agent_mcp_<serveur>` l'est, et les N
    // outils deviennent l'allowlist du SOUS-AGENT (port restreint à ce serveur).
    if (resultat.etat.agentDedie) {
      if (resultat.outils.length > 0) {
        const nomAgent = nomAgentMcp(resultat.etat.nom);
        const dejaPris = agentsVus.get(nomAgent);
        if (dejaPris === undefined) {
          agentsVus.set(nomAgent, resultat.etat.nom);
          const nomsOutils = resultat.outils.map((outil) => outil.nom);
          agentsDedies.push({
            nom: nomAgent,
            serveur: resultat.etat.nom,
            description: descriptionAgentMcp(resultat.etat.nom, resultat.outils),
            consigne: consigneAgentMcp(resultat.etat.nom, resultat.outils),
            outils: nomsOutils,
            port: portServeurRestreint({
              botId,
              serveur: resultat.etat.nom,
              client: resultat.client,
              outils: resultat.outils,
              logger,
            }),
          });
          logger?.info?.("mcp.agent.dedie", {
            bot: botId,
            serveur: resultat.etat.nom,
            outil: nomAgent,
            outils: nomsOutils.length,
          });
        } else {
          // ⚠️ Deux serveurs dont le slug coïncide : le premier déclaré gagne, le
          // second n'obtient PAS d'outil unique sous un nom trafiqué.
          logger?.warn?.("mcp.agent.collision", {
            bot: botId,
            nom: nomAgent,
            premier: dejaPris,
            ecarte: resultat.etat.nom,
          });
        }
      }
      // ⚠️ Les N outils du serveur ne sont PAS exposés au bot : son état les
      // porte quand même (l'interface montre ce que le serveur annonce), et
      // `agentDedie` dit pourquoi ils ne sont pas dans l'allowlist.
      etat.push({
        ...resultat.etat,
        outils: resultat.outils.map((outil) => outil.nom),
      });
      continue;
    }
    const retenus: string[] = [];
    for (const outil of resultat.outils) {
      const dejaVu = vus.get(outil.nom);
      if (dejaVu !== undefined) {
        // ⚠️ Deux serveurs (ou deux outils) qui donnent le même nom exposé : le
        // premier déclaré gagne, le second n'est PAS exposé sous un nom trafiqué.
        logger?.warn?.("mcp.outil.collision", {
          bot: botId,
          nom: outil.nom,
          premier: dejaVu,
          ecarte: outil.serveur,
        });
        continue;
      }
      vus.set(outil.nom, outil.serveur);
      outils.push(outil);
      retenus.push(outil.nom);
    }
    etat.push({ ...resultat.etat, outils: retenus });
  }

  return {
    outils,
    etat,
    agentsDedies,
    async appeler(serveur, outil, args) {
      const nomServeur = String(serveur ?? "").trim();
      return appelerSurServeur({
        botId,
        nomServeur,
        client: clients.get(nomServeur),
        ...(logger !== undefined ? { logger } : {}),
      })(outil, args);
    },
  };
}

/**
 * Appel d'un outil sur UN serveur, avec le journal `mcp.outil.appel` (lot 4).
 *
 * ⚠️ UNE SEULE IMPLÉMENTATION pour le port du bot ET pour le port restreint d'un
 * agent dédié : l'événement `mcp.outil.appel` (serveur, outil, durée, verdict —
 * JAMAIS le jeton ni les arguments) est donc émis de la même façon des deux côtés.
 */
function appelerSurServeur(params: {
  readonly botId: string;
  readonly nomServeur: string;
  readonly client: ClientMcp | undefined;
  readonly logger?: JournalMcp;
}): (outil: string, args?: Record<string, unknown>) => Promise<McpResultatAppel> {
  const { botId, nomServeur, client, logger } = params;
  return async (outil, args) => {
    if (client === undefined) {
      // ⚠️ L'échec d'un appel est JOURNALISÉ comme les autres (même nom
      // d'événement, `ok: false` + code) : sans cela, un outil appelé sur un
      // serveur disparu ne laisserait AUCUNE trace exploitable.
      logger?.warn?.("mcp.outil.appel", {
        bot: botId,
        serveur: nomServeur,
        outil,
        duree_ms: 0,
        ok: false,
        code: "not_configured",
      });
      throw new McpError(
        "not_configured",
        `Le serveur MCP « ${nomServeur} » n'est pas disponible : il n'a pas été découvert ` +
          "au démarrage (jeton absent, serveur injoignable, ou erreur de transport). " +
          "Corrigez-le puis redémarrez : la liste des outils est figée au démarrage.",
      );
    }
    // ⚠️ ÉVÉNEMENT DE JOURNAL `mcp.outil.appel` (lot 4) : il porte le serveur,
    // l'outil, la DURÉE et le verdict (`ok`) — JAMAIS le jeton, JAMAIS les
    // arguments (une valeur d'argument peut être un secret d'utilisateur).
    const debut = Date.now();
    try {
      const resultat = await client.appelerOutil(outil, args);
      const duree = Date.now() - debut;
      // ⚠️ `isError: true` est un ÉCHEC dit par le serveur : il ne doit pas
      // être journalisé comme un succès.
      if (resultat.isError === true) {
        logger?.warn?.("mcp.outil.appel", {
          bot: botId,
          serveur: nomServeur,
          outil,
          duree_ms: duree,
          ok: false,
          is_error: true,
        });
      } else {
        logger?.info?.("mcp.outil.appel", {
          bot: botId,
          serveur: nomServeur,
          outil,
          duree_ms: duree,
          ok: true,
        });
      }
      return resultat;
    } catch (error) {
      logger?.warn?.("mcp.outil.appel", {
        bot: botId,
        serveur: nomServeur,
        outil,
        duree_ms: Date.now() - debut,
        ok: false,
        ...(isMcpError(error) ? { code: error.code } : {}),
        error: messageDe(error),
      });
      throw error;
    }
  };
}

/**
 * PORT RESTREINT d'un serveur pour son agent dédié : `outils` = les N outils de
 * CE serveur, et `appeler` refuse tout autre nom de serveur.
 *
 * ⚠️ C'est la garantie structurelle du sous-agent : même si un modèle inventait
 * un autre nom de serveur, le port ne connaît que celui-ci (les clients des
 * autres serveurs ne lui sont pas passés).
 */
function portServeurRestreint(params: {
  readonly botId: string;
  readonly serveur: string;
  readonly client: ClientMcp | undefined;
  readonly outils: readonly OutilMcpExpose[];
  readonly logger?: JournalMcp;
}): PortOutilsMcp {
  const { botId, serveur, client, logger } = params;
  return {
    outils: params.outils,
    async appeler(nomDemande, outil, args) {
      const nom = String(nomDemande ?? "").trim();
      if (nom !== serveur) {
        throw new McpError(
          "not_configured",
          `L'agent dédié au serveur MCP « ${serveur} » ne peut pas appeler le serveur ` +
            `« ${nom} ».`,
        );
      }
      return appelerSurServeur({
        botId,
        nomServeur: serveur,
        client,
        ...(logger !== undefined ? { logger } : {}),
      })(outil, args);
    },
  };
}
