// Yuki — CARTE D'ERREUR TYPÉE dans le fil (brique holaf `chaterror`).
//
// ⚠️ CE QUE C'EST : la seule façon dont un ÉCHEC DE TOUR est montré dans le fil.
// Avant, une erreur était un texte brut posé dans la bulle (« Le modèle n'a pas
// répondu (aucun détail fourni) ») ou une bulle « erreur » : impossible de savoir
// si c'était un silence du modèle, une coupure réseau, un refus HTTP ou un
// abandon — et donc impossible de proposer « Réessayer » à bon escient.
//
// ⚠️ LA BRIQUE DÉCIDE, YUKI AFFICHE. Ce qui est délégué : la NORMALISATION du code
// (`normalizeCode`, alias `timeout`/`network_error`…), la NATURE (`kind`) et la
// RÉESSAYABILITÉ (`retryable`), la priorité donnée au MESSAGE RÉEL de l'hôte sur
// un libellé générique (`errorMessage`). Ce qui reste ici : les libellés FRANÇAIS
// (Yuki n'a pas de moteur i18n à clés : ses textes d'interface sont des constantes
// françaises exportées), les CLASSES (`error-card*`, voir `styles.css`) et l'ARBRE
// DOM construit à la main.
//
// ⚠️ POURQUOI PAS `renderErrorCard` : la brique rend une CHAÎNE HTML, que Yuki
// n'insère jamais (`innerHTML` interdit, CSP `style-src 'self'`) et dont les
// classes internes (`holaf-chat-error__*`) seraient imposées à `styles.css`. On
// consomme donc la brique pour ce qu'elle décide — `describeError`, qui porte
// TOUTE la logique — et on garde la même grammaire visuelle que le reste du fil.
// L'attribut `data-error-code`/`data-error-kind` est conservé à l'identique pour
// que la carte reste recognisable par la même convention que la brique.
//
// ⚠️ AUCUN texte d'erreur n'est interprété comme du balisage : tout passe par
// `textContent` (jamais `innerHTML`), donc ni une balise ni un handler ne peut
// sortir d'un message du fournisseur.
//
// ⚠️ UNE SEULE CARTE ACTIVE À LA FOIS : une relance ne doit jamais partir d'une
// carte périmée (le serveur rejoue le DERNIER message utilisateur, pas celui de
// la carte cliquée). Les cartes précédentes sont donc désactivées silencieusement
// (`disabled`), jamais retirées du fil : l'historique des échecs reste lisible.

import HolafChatError from "./vendor/holaf/holaf-chat-error.js";

/** Classe de la carte (l'élément est créé et possédé par Yuki). */
export const ERROR_CARD_CLASS = "error-card";

/** Classes des enfants de la carte. */
export const ERROR_CARD_CLASSES = Object.freeze({
  title: "error-card__title",
  message: "error-card__message",
  actions: "error-card__actions",
  retry: "error-card__retry",
});

/** Attribut de délégation du bouton (même convention que la brique). */
export const RETRY_ATTRIBUTE = "data-error-action";

/**
 * Libellés FRANÇAIS (Yuki n'a pas de moteur i18n : un seul jeu de textes, en
 * français, comme `tool-chip.js` / `activity.js`). Les messages ne sont utilisés
 * que si l'hôte n'en fournit AUCUN : le message réel de l'erreur prime toujours.
 */
export const ERROR_LABELS = Object.freeze({
  title: Object.freeze({
    stream_idle: "Le modèle ne répond plus",
    stream_network: "Connexion perdue",
    http_error: "Erreur du serveur",
    llm_error: "La génération a échoué",
    turn_aborted: "Tour interrompu",
    unknown: "Erreur inattendue",
  }),
  message: Object.freeze({
    stream_idle: () => "Le modèle a cessé d'émettre : plus aucune donnée reçue.",
    stream_network: () => "La connexion a été interrompue pendant le tour.",
    http_error: (params) =>
      params && params.status
        ? `Le serveur a répondu HTTP ${params.status}.`
        : "Le serveur a répondu une erreur.",
    llm_error: () => "Le modèle a signalé une erreur pendant la génération.",
    turn_aborted: () => "Le tour a été interrompu avant la réponse.",
    unknown: () => "Une erreur inattendue est survenue.",
  }),
  retry: "Réessayer",
});

/**
 * Codes de la façade Pi (`src/pi/errors.ts`) → codes canoniques de la brique.
 *
 * ⚠️ Un code ABSENT de cette table n'est PAS assimilé : il ressort en `unknown`
 * (ni réessayable ni fatal) et garde son message réel. `PI_SESSION_ERROR` et
 * `bad_request` sont volontairement absents : relancer n'y changerait rien.
 */
export const ERROR_CODE_MAP = Object.freeze({
  PI_TIMEOUT: "stream_idle",
  PI_PROMPT_REJECTED: "llm_error",
  PI_ABORTED: "turn_aborted",
  LLM_UNAVAILABLE: "llm_error",
  // Coupure réseau vue par le NAVIGATEUR (socket fermée) : la relance a un sens.
  stream_network: "stream_network",
});

/** Motifs d'un SILENCE du modèle (le flux s'est tu) dans un message d'échec. */
const IDLE_PATTERNS = [/inactiv/i, /silence/i, /délai/i, /delai/i, /timeout/i];

/** Statut HTTP lisible dans un message d'erreur (« HTTP 503 », « (402) »). */
export function httpStatusOf(message) {
  const text = typeof message === "string" ? message : "";
  if (text === "") return null;
  const named = /HTTP\s*(\d{3})/i.exec(text);
  if (named) return Number(named[1]);
  const bare = /\b([45]\d{2})\b/.exec(text);
  return bare ? Number(bare[1]) : null;
}

/**
 * Affine un code DÉJÀ reconnu avec ce que dit le message (statut HTTP, silence).
 *
 * ⚠️ Réservé aux codes RECONNUS : un code inconnu ne doit jamais devenir
 * « réessayable » par déduction — c'est le contrat de la brique.
 * @param {string} code code canonique déjà retenu
 * @param {string} message message réel de l'échec
 * @returns {string}
 */
function refineKnownCode(code, message) {
  if (code !== "llm_error" && code !== "stream_idle") return code;
  if (httpStatusOf(message) !== null) return "http_error";
  if (code === "llm_error") {
    for (const pattern of IDLE_PATTERNS) {
      if (pattern.test(message)) return "stream_idle";
    }
  }
  return code;
}

/**
 * Code canonique d'un échec de Yuki : son code de façade s'il est connu, sinon
 * une lecture MINIMALE du message (statut HTTP, silence du modèle) — jamais une
 * invention, et jamais pour un code que la brique ne reconnaît pas.
 * @param {{code?: string, message?: string}} err
 * @returns {string} code canonique de la brique
 */
export function canonicalErrorCode(err) {
  const source = err && typeof err === "object" ? err : {};
  const raw = typeof source.code === "string" ? source.code.trim() : "";
  const message = typeof source.message === "string" ? source.message : "";
  if (raw !== "") {
    const mapped = ERROR_CODE_MAP[raw];
    if (mapped !== undefined) return refineKnownCode(mapped, message);
    // Un code déjà canonique (ou un alias documenté de la brique) est respecté.
    const normalized = HolafChatError.normalizeCode(raw);
    if (normalized !== "unknown") return refineKnownCode(normalized, message);
    // Code INCONNU de la façade : la brique le dit `unknown` (ni réessayable ni
    // fatal) et le message réel reste affiché. On ne devine rien à sa place.
    return "unknown";
  }
  if (httpStatusOf(message) !== null) return "http_error";
  for (const pattern of IDLE_PATTERNS) {
    if (pattern.test(message)) return "stream_idle";
  }
  return "unknown";
}

/**
 * Description TYPÉE d'un échec, avec les libellés français de Yuki.
 * @param {{code?: string, message?: string, status?: number}} err
 * @returns {{code: string, rawCode: string, kind: string, title: string,
 *   message: string, retryable: boolean, status: (number|string|null)}}
 */
export function describeChatError(err) {
  const source = err && typeof err === "object" ? err : {};
  const message = typeof source.message === "string" ? source.message : "";
  const status =
    typeof source.status === "number" ? source.status : httpStatusOf(message);
  return HolafChatError.describeError(
    {
      code: canonicalErrorCode({ ...source, message }),
      message,
      ...(status !== null && status !== undefined ? { status } : {}),
    },
    ERROR_LABELS,
  );
}

/**
 * Fabrique le gestionnaire des cartes d'erreur du fil.
 *
 * @param {object} deps
 * @param {HTMLElement} deps.container conteneur du fil (`#conversation`).
 * @param {Document} [deps.doc] document (injectable pour les tests).
 * @param {() => boolean} [deps.canRetry] état COURANT (tour au repos + connecté) :
 *   évalué à chaque rendu et à chaque `refresh()` — jamais figé au rendu.
 * @param {(info: object) => void} [deps.onRetry] clic sur « Réessayer ».
 * @returns {{
 *   show(err: object, opts?: object): HTMLElement|null,
 *   refresh(): void,
 *   removeCard(): boolean,
 *   current(): object|null,
 *   reset(): void,
 * }}
 */
export function createErrorCards({ container, doc, canRetry, onRetry } = {}) {
  if (!container) throw new Error("createErrorCards : conteneur absent");
  const document_ =
    doc ?? container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!document_) throw new Error("createErrorCards : document absent");

  const autorise = typeof canRetry === "function" ? canRetry : () => true;
  const relancer = typeof onRetry === "function" ? onRetry : () => undefined;

  /** Carte ACTIVE (seule autorisée à relancer) — `null` quand il n'y en a plus. */
  let active = null;

  function element(tag, className, text) {
    const node = document_.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * Construit la carte d'une description typée.
   * @param {object} info description (`describeError` de la brique)
   * @param {{retry?: boolean}} [opts]
   * @returns {{card: HTMLElement, button: (HTMLElement|null)}}
   */
  function build(info, { retry = false } = {}) {
    const card = element("div", ERROR_CARD_CLASS);
    card.setAttribute("role", "alert");
    // Même convention que la brique : l'erreur reste interrogeable à l'identique.
    card.setAttribute("data-error-code", info.code);
    card.setAttribute("data-error-kind", info.kind);
    card.appendChild(element("div", ERROR_CARD_CLASSES.title, info.title));
    if (info.message !== "") {
      card.appendChild(element("div", ERROR_CARD_CLASSES.message, info.message));
    }
    if (retry === false) return { card, button: null };
    const actions = element("div", ERROR_CARD_CLASSES.actions);
    const button = element("button", ERROR_CARD_CLASSES.retry, ERROR_LABELS.retry);
    button.type = "button";
    button.setAttribute(RETRY_ATTRIBUTE, "retry");
    // ⚠️ DÉSACTIVÉ par défaut : la carte est souvent rendue AVANT que le tour ne
    // soit officiellement terminé (`run_finished` précède `state`). `refresh()`
    // rouvre le bouton dès que l'état courant l'autorise (voir `app.js`).
    button.disabled = true;
    button.addEventListener("click", () => {
      if (!active || active.card !== card) return;
      if (button.disabled) return;
      relancer(active.info);
    });
    actions.appendChild(button);
    card.appendChild(actions);
    return { card, button };
  }

  /**
   * Affiche la carte d'un échec.
   * @param {object} err `{code?, message?, status?}` (trame serveur, ou faute locale)
   * @param {object} [opts]
   *   parent : élément qui reçoit la carte (défaut : le conteneur du fil)
   *   host   : élément à RETIRER lors d'une relance (la bulle d'erreur)
   *   before : nœud devant lequel insérer (défaut : à la fin)
   *   retry  : `true` pour proposer « Réessayer » (défaut : `false`)
   * @returns {HTMLElement|null} la carte, ou `null` si la brique a échoué
   */
  function show(err, opts = {}) {
    let info;
    try {
      info = describeChatError(err);
    } catch {
      return null; // repli à la charge de l'appelant (texte brut)
    }
    const parent = opts.parent ?? container;
    let built;
    try {
      built = build(info, { retry: opts.retry === true });
    } catch {
      return null;
    }
    // Une seule carte ACTIVE : la précédente ne relance plus (son message n'est
    // plus le dernier de la conversation si un nouveau tour a échoué depuis).
    if (active && active.button) {
      active.button.disabled = true;
      active.button.setAttribute(RETRY_ATTRIBUTE, "none");
    }
    active = {
      info,
      card: built.card,
      button: built.button,
      host: opts.host ?? null,
      retryable: info.retryable,
    };
    if (opts.before && opts.before.parentNode === parent) {
      parent.insertBefore(built.card, opts.before);
    } else {
      parent.appendChild(built.card);
    }
    refresh();
    return built.card;
  }

  /** Réévalue l'état du bouton de la carte active (jamais un état figé au rendu). */
  function refresh() {
    if (!active || !active.button) return;
    active.button.disabled = active.retryable !== true || autorise() !== true;
  }

  /**
   * Retire du fil la carte active ET son hôte (la bulle d'erreur), pour qu'une
   * relance ne laisse pas derrière elle un échec périmé.
   * @returns {boolean} `true` si quelque chose a été retiré
   */
  function removeCard() {
    if (!active) return false;
    const { card, host } = active;
    active = null;
    // ⚠️ On ne retire l'hôte que s'il est DISTINCT du conteneur du fil : une
    // carte posée directement dans le fil ne doit jamais emporter la conversation.
    const target = host && host !== container ? host : card;
    if (target && target.parentNode) {
      target.parentNode.removeChild(target);
      return true;
    }
    return false;
  }

  /** Oublie la carte active SANS toucher au DOM (le fil est reconstruit). */
  function reset() {
    active = null;
  }

  return {
    show,
    refresh,
    removeCard,
    reset,
    current: () => active,
  };
}
