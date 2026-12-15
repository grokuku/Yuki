/**
 * Panneau « Discussions » de la page `/config` — **Mattermost ET Discord** (lot 21).
 *
 * Il branche Yuki sur une plateforme de discussion : pour Mattermost l'URL du serveur,
 * pour Discord le serveur à suivre et la borne d'envoi ; dans les deux cas le JETON du bot
 * (saisi UNE SEULE FOIS, jamais réaffiché), l'état de la connexion, l'avancement du
 * backfill (deux semaines) et la liste des canaux suivis.
 *
 * Routes utilisées (aucune dépendance nouvelle, toutes same-origin et gardées par
 * l'en-tête `X-Yuki-Config: 1`) :
 *   GET   /api/chat/status                 → état complet (mode, plateformes)
 *   PUT   /api/chat/mattermost             → { baseUrl }
 *   PUT   /api/chat/discord                → { guildId?, maxUploadBytes? }
 *   POST  /api/chat/<plateforme>/jeton     → { jeton }  ⚠️ jamais relu
 *   POST  /api/chat/<plateforme>/connexion → démarrage de la synchronisation
 *
 * ⚠️ CSP STRICTE (`default-src 'none'`, `style-src 'self'`) : aucun `innerHTML`, aucun
 * attribut `style`, aucun appel du NAVIGATEUR vers Mattermost ni vers Discord. Tout passe
 * par le gateway : le jeton ne quitte donc jamais le serveur (il n'est même pas relu par
 * cette page, qui n'apprend que « jeton enregistré : oui / non »).
 *
 * ⚠️ UN SEUL code pour les deux plateformes (`renderPlatform`) : recopier le panneau pour
 * Discord aurait dupliqué la saisie du jeton, l'affichage de l'état et de la liste des
 * canaux — c'est-à-dire exactement ce qui ne doit pas diverger entre deux plateformes.
 *
 * ⚠️ LIMITES AFFICHÉES, pas cachées : les demandes d'APPROBATION ne sont pas relayées dans
 * un canal et la MÉMOIRE durable n'est pas branchée en mode distant.
 *
 * ⚠️ CE PANNEAU NE PORTE PLUS LES DEUX INTERRUPTEURS D'ACCÈS DISTANT : « Agents
 * distants » (`chat.remoteAgents`) et « Outils distants » (`chat.remoteTools`) sont
 * des clés d'INSTANCE (classement validé) et vivent désormais dans le catalogue de
 * la page Instance, onglet « Agents » (`config-fields.js`, groupe `acces-distant`).
 * Seuls les INTERRUPTEURS de plateforme d'UN bot (`chat.mattermost.enabled`,
 * `chat.discord.enabled`) et ses jetons restent ici — plus de menu exclusif :
 * le LOCAL n'est pas un choix, il est toujours disponible.
 */

import { badgeFor } from "./chat-mode.js";
import { BOT_WRITE_HEADERS, cheminConfigBot } from "./bots-api.js";
import {
  nomSecretChatBot,
  nomsSecretsChatBot,
  texteEtatJetonBot,
} from "./jetons-chat-bot.js";
import { formatDateTimeFr } from "./horodatage.js";

/** En-tête exigé par les routes de discussion (lecture ET écriture). */
const READ_HEADERS = { accept: "application/json", "x-yuki-config": "1" };
const WRITE_HEADERS = { "content-type": "application/json", "x-yuki-config": "1" };

function h(tag, props = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "on" && typeof value === "function") el.addEventListener("click", value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false && value !== undefined && value !== null) {
      el.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Horodatage lisible — fuseau `ui.timeZone` (défaut UTC), suffixé, jamais celui du navigateur. */
function formatDate(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return formatDateTimeFr(date);
}

/** Message d'erreur rendu par le serveur (français), sinon le code HTTP. */
function apiMessage(error, fallback) {
  const data = error?.data ?? {};
  return data.message ?? data.error ?? error?.message ?? fallback;
}

/** Libellés des modes de réponse (mêmes mots que le menu contextuel du canal). */
export const REPLY_MODE_TEXT = {
  tout: "Répondre à tous les messages",
  auto: "Répondre quand on s'adresse à elle (jugé par le modèle)",
  mention: "Répondre seulement si elle est citée",
};

/** Texte du réglage « COMMENT répondre » (`fil` | `nouveau`), valeur EFFECTIVE. */
export const REPLY_STYLE_TEXT = {
  fil: "réponse dans le fil",
  nouveau: "nouveau message",
};

/** Texte du réglage « CITER l'auteur » (`oui` | `non`), valeur EFFECTIVE. */
export const QUOTE_AUTHOR_TEXT = {
  oui: "mention de l'auteur (notifie)",
  non: "sans mention",
};

/** Texte du bandeau « historique antérieur non importé ». */
export const BACKFILL_BANNER =
  "Historique antérieur non importé : le backfill est borné à 2 semaines ET à 1 000 " +
  "messages par canal. Ce qui précède reste sur la plateforme, Yuki ne l'a pas lu.";

/**
 * Avertissement affiché quand l'intent `MESSAGE_CONTENT` n'est pas activé.
 *
 * ⚠️ C'est LA cause n°1 de « le bot est connecté mais ne répond pas » : sans cet intent,
 * Discord envoie les messages avec un contenu VIDE. Le panneau le dit EN GRAS, avant que
 * l'utilisateur ne cherche ailleurs.
 */
export const MESSAGE_CONTENT_WARNING =
  "⚠️ L'intent privilégié MESSAGE_CONTENT n'est pas activé : Discord renvoie des messages " +
  "au contenu VIDE, et Yuki ne lit que ceux où elle est citée. Activez-le dans le portail " +
  "développeur (Applications → votre bot → Bot → Privileged Gateway Intents → MESSAGE " +
  "CONTENT), puis relancez la connexion.";

/** Texte de l'état de l'intent quand il EST actif (ou pas encore lu). */
export const MESSAGE_CONTENT_OK = "Intent MESSAGE_CONTENT : activé.";
export const MESSAGE_CONTENT_UNKNOWN =
  "Intent MESSAGE_CONTENT : pas encore vérifié (lancez la connexion pour le savoir).";

/**
 * Nombre lisible d'octets (français, une décimale).
 *
 * ⚠️ Sert à AFFICHER l'ampleur de ce qu'une suppression ferait perdre — jamais à décider.
 */
export function formatOctets(octets) {
  const n = Number.isFinite(octets) ? Math.max(0, Math.trunc(octets)) : 0;
  if (n < 1024) return `${n} octet${n > 1 ? "s" : ""}`;
  const ko = n / 1024;
  if (ko < 1024) return `${ko.toFixed(1).replace(".", ",")} Kio`;
  return `${(ko / 1024).toFixed(1).replace(".", ",")} Mio`;
}

/** Phrase de confirmation de la case à cocher (saisie EXPLICITE, pas un simple « OK »). */
export const CONFIRMATION_SUPPRESSION =
  "Je comprends que ces conversations seront effacées définitivement et ne pourront " +
  "pas être récupérées.";

/**
 * Texte affiché AVANT de supprimer : ce qui sera perdu, en clair.
 *
 * ⚠️ On ne demande pas de confirmer une destruction sans en montrer l'ampleur : nombre de
 * conversations, nombre de messages, taille du miroir.
 */
export function texteSuppression(platform, miroir) {
  const nom = platform === "discord" ? "Discord" : "Mattermost";
  const conversations = Number(miroir?.conversations ?? 0);
  const messages = Number(miroir?.messages ?? 0);
  const octets = Number(miroir?.octets ?? 0);
  return (
    `La connexion ${nom} sera supprimée : ${conversations} ` +
    `conversation${conversations > 1 ? "s" : ""} et ${messages} ` +
    `message${messages > 1 ? "s" : ""} du miroir (${formatOctets(octets)}) seront ` +
    "effacés, ainsi que le jeton du bot dans le coffre."
  );
}

/** Texte du débranchement (action NON destructive : le miroir reste). */
export function texteDebranchement(platform, miroir) {
  const nom = platform === "discord" ? "Discord" : "Mattermost";
  const conversations = Number(miroir?.conversations ?? 0);
  return (
    `Débrancher ${nom} ? Le jeton du bot sera effacé et la synchronisation arrêtée. ` +
    `Les ${conversations} conversation${conversations > 1 ? "s" : ""} déjà importée` +
    `${conversations > 1 ? "s" : ""} resteront lisibles dans leur onglet : il suffira de ` +
    "remettre le jeton pour repartir."
  );
}

/** Description d'une plateforme : ce qui la distingue, rien de plus. */
const PLATFORMS = [
  {
    id: "mattermost",
    titre: "Discussions — Mattermost",
    intro:
      "Yuki lit les canaux Mattermost dont son bot est membre (deux semaines d'historique, " +
      "1 000 messages par canal au plus) et y répond selon le mode choisi par canal " +
      "(clic droit sur le canal, dans la barre latérale).",
    /** Champs propres à la plateforme, au-dessus du jeton. */
    extraFields: "mattermost",
  },
  {
    id: "discord",
    titre: "Discussions — Discord",
    intro:
      "Yuki lit les salons TEXTE des serveurs Discord où son bot est présent (deux " +
      "semaines d'historique, 1 000 messages par canal au plus). Les fils ne sont pas des " +
      "conversations : leurs messages rejoignent le salon qui les contient.",
    extraFields: "discord",
  },
];


/**
 * Monte le panneau (une section par plateforme câblée côté serveur).
 *
 * @param {object} deps
 * @param {HTMLElement} deps.root conteneur (`#chat-root`).
 * @param {object} [deps.HolafModal] modale de la brique (`alert`).
 * @param {(url: string, init?: RequestInit) => Promise<Response>} [deps.fetchImpl] `fetch` injectable (tests).
 * @param {string} [deps.botId] bot AFFICHÉ (`/bots?b=<id>`). Absent ou égal à
 *   `botDuRun` ⇒ panneau d'INSTANCE (`/api/chat/**`) ; sinon le panneau vise SES
 *   routes et SON jeton (`initChatPanelBot`).
 * @param {string} [deps.botDuRun] bot du RUN (`GET /api/bots` → `botDuRun`) :
 *   le seul que servent les routes d'instance `/api/chat/**`.
 * @param {string} [deps.botNom] nom lisible du bot affiché.
 * @param {boolean} [deps.botDemarre] ce qui TOURNE (`execution.demarre`), distinct
 *   de « actif » : un bot arrêté reste configurable.
 * @param {() => void} [deps.onFirstRender] appelé UNE fois, après la PREMIÈRE
 *   lecture de l'état (succès ou échec) et le rendu qui la suit. Sert aux ancres
 *   (`/config#chat-remote-agents`) : la hauteur de la page n'est définitive qu'à ce
 *   moment-là (les sections des plateformes sont remplies par cette lecture).
 */
export function initChatPanel(deps) {
  const root = deps.root;
  if (!root) throw new Error("initChatPanel : racine absente");
  const modal = deps.HolafModal ?? null;
  const doFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  /**
   * Bot AFFICHÉ (`/bots?b=<id>`) et bot du RUN (`GET /api/bots` → `botDuRun`).
   *
   * ⚠️ LOT 42 — POURQUOI CE PANNEAU SAIT VISER UN AUTRE BOT QUE CELUI DE LA PILE :
   * les routes d'instance `/api/chat/**` sont liées au bot de la PILE (elles lisent et
   * écrivent SON miroir, SON jeton, SES interrupteurs). Les monter pour un autre bot
   * afficherait les réglages de `yuki` et écrirait CHEZ LUI. Pour tout autre bot, le
   * panneau passe donc par SES routes : `PUT /api/bots/<id>/config` (réglages propres)
   * et le coffre (`POST /api/secrets`, nom `YUKI_CHAT_<BOT>__<PLATEFORME>`).
   */
  const botId = typeof deps.botId === "string" ? deps.botId : "";
  /** Nom lisible du bot affiché (libellés des interrupteurs : « Activer Discord pour Yuki »). */
  const botNom = typeof deps.botNom === "string" ? deps.botNom : "";
  // ⚠️ LOT 45 : aucun bot du run connu (liste vide, API injoignable) ⇒ `""`.
  // Le panneau retombe alors sur les routes d'INSTANCE, jamais sur un « yuki »
  // inventé qui écrirait chez un bot supprimé.
  const botDuRun = typeof deps.botDuRun === "string" ? deps.botDuRun : "";
  if (botId !== "" && botId !== botDuRun) {
    return initChatPanelBot({ ...deps, botId, botDuRun });
  }
  const onFirstRender = typeof deps.onFirstRender === "function" ? deps.onFirstRender : null;
  let premiereLectureTerminee = false;
  /** ⚠️ Une SEULE fois : ensuite l'utilisateur est maître de son défilement. */
  function signalerPremierRendu() {
    if (premiereLectureTerminee) return;
    premiereLectureTerminee = true;
    onFirstRender?.();
  }
  /**
   * État PARTAGÉ par les sections (une seule requête `GET /api/chat/status`).
   *
   * ⚠️ Aucune donnée secrète : URL, booléens, compteurs. Chaque section relit ce qu'elle
   * doit afficher ; aucune ne garde une copie qui pourrait diverger.
   */
  const shared = { state: null, error: undefined };

  async function request(url, init) {
    const response = await doFetch(url, init);
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (!response.ok) {
      const error = new Error(data?.message ?? `HTTP ${response.status}`);
      error.data = data;
      throw error;
    }
    return data;
  }

  async function refresh() {
    try {
      shared.state = await request("/api/chat/status", { headers: READ_HEADERS, cache: "no-store" });
      shared.error = undefined;
      mount();
      for (const platform of platforms) platform.render();
      signalerPremierRendu();
    } catch (error) {
      // ⚠️ ON N'INVENTE RIEN : l'état précédent est OUBLIÉ (un état périmé serait un
      // mensonge de plus) et le réglage « Agents distants » affiche « Valeur inconnue »
      // avec ses contrôles DÉSACTIVÉS — il ne retombe jamais sur « Désactivés (défaut) ».
      const message = apiMessage(error, "erreur inconnue");
      shared.state = null;
      shared.error = message;
      // Journalisation côté client, SANS secret : la route ne rend que URL, booléens,
      // compteurs (jamais un jeton).
      console.warn("[config/chat] état des discussions illisible :", message);
      for (const platform of platforms) {
        platform.setError(`Impossible de lire l'état des discussions : ${message}`);
        // ⚠️ `render()` après l'échec : l'interrupteur repasse à « État inconnu »
        // et DÉSACTIVÉ. Sans ce rappel il gardait l'affichage de la lecture
        // précédente (ou « Désactivée »), donc un état périmé — ou inventé.
        platform.render?.();
      }
      signalerPremierRendu();
    }
  }

  async function report(onFallback, titre, error) {
    const message = apiMessage(error, "erreur inconnue");
    if (modal?.alert) await modal.alert(titre, message, { okText: "Compris" });
    else onFallback(`${titre} — ${message}`);
  }

  /** Une section par plateforme, construite par la MÊME fabrique. */
  const platforms = PLATFORMS.map((description) =>
    renderPlatform({ description, request, report, shared, refresh, modal, botDuRun, botNom }),
  );

  /**
   * ⚠️ LES DEUX INTERRUPTEURS D'ACCÈS DISTANT NE SONT PLUS ICI. « Agents distants »
   * et « Outils distants » (`chat.remoteAgents`, `chat.remoteTools`) sont des clés
   * d'INSTANCE depuis le classement validé (`docs/classement-des-reglages.md`) :
   * ils sont rendus par le CATALOGUE de la page Instance (onglet « Agents »,
   * `config-fields.js` groupe `acces-distant`, `#chat-remote-agents` /
   * `#chat-remote-tools`). Ce panneau-ci ne rend plus que les PLATEFORMES et les
   * canaux suivis de CE bot (ses interrupteurs de plateforme restent des clés de bot).
   *
   * ⚠️ Les garder ici en double aurait créé DEUX contrôles écrivant la même clé,
   * dont un sur une route qui la refuse (`instance_scoped_field`).
   */
  const limites = h("p", {
    class: "config-helper",
    text:
      "Limites assumées : les demandes d'APPROBATION ne sont pas relayées dans un canal " +
      "(une approbation se donne dans l'interface web), et la MÉMOIRE durable n'est pas " +
      "branchée en mode distant — il n'existe donc AUCUN réglage pour l'activer. Les deux " +
      "interrupteurs qui décident des outils d'un canal (« Agents distants », « Outils " +
      "distants ») sont communs à l'installation : voir Configuration → Agents.",
  });

  /**
   * Monte les sections RÉELLEMENT câblées côté serveur.
   *
   * ⚠️ On ne rend PAS une section pour une plateforme non câblée : afficher « État
   * Discord indisponible » dans un processus qui n'a jamais eu de client Discord serait
   * une fausse alerte. Avant le premier état, les deux sections sont montées (elles
   * affichent alors la raison de l'échec de lecture).
   */
  function mount() {
    const visibles =
      shared.state === null
        ? platforms
        : platforms.filter((platform) => shared.state?.[platform.platform] !== undefined);
    root.replaceChildren(...visibles.map((platform) => platform.element), limites);
  }
  mount();

  void refresh();
  return { element: root, refresh };
}

/**
 * Fabrique d'une section de plateforme.
 *
 * ⚠️ Tout ce qui n'est PAS spécifique (badge, raison, jeton, backfill, canaux) est écrit
 * ici UNE fois. Les `extraFields` sont la seule différence : URL du serveur pour Mattermost,
 * serveur suivi + borne d'envoi pour Discord.
 *
 * ⚠️ INTERRUPTEUR DE PLATEFORME ICI AUSSI (2026-12-15) : ce panneau est celui du BOT DE LA
 * PILE, et il n'offrait AUCUN interrupteur `chat.<plateforme>.enabled` — le réglage
 * n'était réglable que pour un AUTRE bot (`initChatPanelBot`). Un bot de la pile dont
 * l'interrupteur était allumé sans jeton affichait donc un avertissement dans la barre
 * latérale (« Discord est ACTIVÉ mais aucun jeton n'est enregistré ») SANS aucun moyen de
 * l'éteindre depuis l'interface. Le bouton écrit sur la route DU BOT
 * (`PUT /api/bots/<botDuRun>/config`, clé `scope: bot`), jamais sur `/api/config` (qui la
 * refuse : `bot_scoped_field`).
 */
function renderPlatform({
  description,
  request,
  report,
  shared,
  refresh,
  modal,
  botDuRun,
  botNom,
}) {
  const platform = description.id;
  const section = h("section", { class: "config-group" });
  const title = h("h2", { class: "config-group__title", text: description.titre });
  const intro = h("p", { class: "config-helper", text: description.intro });
  const statusLine = h("p", { class: "config-helper chat-panel__status" });
  const reasonLine = h("p", { class: "config-helper chat-panel__reason" });
  reasonLine.hidden = true;
  // ⚠️ L'avertissement d'INTENT est un vrai bandeau (rouge) : c'est un prérequis manquant,
  // pas une information neutre.
  const intentLine = h("p", { class: "config-error" });
  intentLine.hidden = true;

  // ─── Interrupteur de la plateforme POUR CE BOT ───────────────────────────
  // ⚠️ Sans lui, le bandeau de la barre latérale renvoyait vers un réglage
  // introuvable (« /bots?b=<bot> → Plateformes → « Discussions — Discord » »).
  // Règle utilisateur absolue : TOUT réglage est éditable depuis l'interface web.
  //
  // ⚠️ LIBELLÉ CORRIGÉ (2026-12-15 15:20, « je ne peux pas désactiver pour yuki ») :
  // l'en-tête disait « Plateforme activée pour <bot> » — il AFFIRMAIT l'activation
  // même quand l'interrupteur était éteint, et ne nommait pas la plateforme : à
  // côté d'un bouton « Désactivée », cela se lisait « c'est activé, je ne peux pas
  // le désactiver ». Le contrôle porte donc le nom de la plateforme ET le nom du
  // bot (« Activer Discord pour Yuki »), comme dans le panneau par bot
  // (`initChatPanelBot`, « Plateforme activée »).
  // ⚠️ ÉTAT INCONNU = INTERRUPTEUR DÉSACTIVÉ : tant que le serveur n'a pas dit
  // la valeur (`plateformes.<p>`), le bouton ne prétend NI « activée » NI
  // « désactivée » — y compris quand la lecture a ÉCHOUÉ (chemin `refresh`).
  let activationRow = null;
  let activationButton = null;
  let activationState = null;
  const botCible = typeof botDuRun === "string" ? botDuRun.trim() : "";
  if (botCible !== "") {
    const nomPlateforme = platform === "discord" ? "Discord" : "Mattermost";
    const nomBot = typeof botNom === "string" && botNom.trim() !== "" ? botNom.trim() : botCible;
    activationButton = h("button", {
      class: "button button--small",
      type: "button",
      id: `chat-${platform}-enabled`,
      "aria-pressed": "false",
      text: "État inconnu",
    });
    // ⚠️ Désactivé À LA CRÉATION : avant la première lecture, on ne sait rien.
    activationButton.disabled = true;
    activationState = h("p", { class: "config-helper" });
    activationButton.addEventListener("click", () => {
      void (async () => {
        // ⚠️ État inconnu ⇒ aucun clic n'écrit : on n'allume pas « à l'aveugle » une
        // plateforme dont on croit seulement qu'elle est éteinte (le bouton est
        // déjà DÉSACTIVÉ dans le DOM ; ce garde couvre un clic programmatique).
        if (activationButton.disabled) return;
        const actif = activationButton.getAttribute("aria-pressed") === "true";
        activationButton.disabled = true;
        try {
          // ⚠️ Route DU BOT : `chat.<plateforme>.enabled` est une clé `scope: bot`.
          await request(cheminConfigBot(botCible), {
            method: "PUT",
            headers: BOT_WRITE_HEADERS,
            body: JSON.stringify({ [`chat.${platform}.enabled`]: actif ? "off" : "on" }),
          });
          // ⚠️ On RELIT l'état après l'écriture : l'interrupteur affiche la valeur
          // du SERVEUR, jamais celle qu'on croit avoir écrite.
          await refresh();
        } catch (error) {
          await report(setError, "Plateforme non enregistrée", error);
        } finally {
          // ⚠️ `render()` a pu laisser le bouton DÉSACTIVÉ (état inconnu) : on ne
          // le réactive ici que si l'état est connu (le drapeau du serveur).
          if (typeof shared.state?.plateformes?.[platform] === "boolean") {
            activationButton.disabled = false;
          }
        }
      })();
    });
    activationRow = h("div", { class: "chat-panel__field" }, [
      h("label", {
        class: "config-label",
        for: `chat-${platform}-enabled`,
        text: `Activer ${nomPlateforme} pour ${nomBot}`,
      }),
      h("div", { class: "config-actions" }, [activationButton]),
      activationState,
      h("p", {
        class: "config-helper",
        text:
          `${nomPlateforme} est un interrupteur PROPRE À CE BOT : un jeton posé n'active ` +
          "rien à lui seul, et l'allumer sans jeton n'ouvre aucune connexion. Le local " +
          "n'est pas concerné : il reste toujours disponible.",
      }),
    ]);
  }

  // ─── Champs propres à la plateforme ─────────────────────────────────────
  let extraRow = null;
  let urlInput = null;
  let guildInput = null;
  let uploadInput = null;
  if (description.extraFields === "mattermost") {
    urlInput = h("input", {
      class: "config-input",
      type: "url",
      id: "chat-mattermost-url",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: "https://mattermost.exemple.fr",
      "aria-label": "URL du serveur Mattermost",
    });
    const saveUrl = h("button", {
      class: "button button--small",
      type: "button",
      text: "Enregistrer l'URL",
    });
    saveUrl.addEventListener("click", () => {
      void (async () => {
        try {
          await request("/api/chat/mattermost", {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ baseUrl: urlInput.value.trim() }),
          });
          await refreshSelf();
        } catch (error) {
          await report(setError, "URL non enregistrée", error);
        }
      })();
    });
    extraRow = h("div", { class: "chat-panel__field" }, [
      h("label", { class: "config-label", for: "chat-mattermost-url", text: "URL du serveur" }),
      h("div", { class: "config-actions" }, [urlInput, saveUrl]),
    ]);
  } else {
    guildInput = h("input", {
      class: "config-input",
      type: "text",
      id: "chat-discord-guild",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: "identifiant du serveur (vide = tous)",
      "aria-label": "Serveur Discord à suivre",
    });
    uploadInput = h("input", {
      class: "config-input",
      type: "number",
      id: "chat-discord-upload",
      min: "1",
      step: "1048576",
      "aria-label": "Borne d'envoi par fichier (octets)",
    });
    const saveSettings = h("button", {
      class: "button button--small",
      type: "button",
      text: "Enregistrer les réglages",
    });
    saveSettings.addEventListener("click", () => {
      void (async () => {
        const bytes = Number.parseInt(uploadInput.value, 10);
        try {
          await request("/api/chat/discord", {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
              guildId: guildInput.value.trim(),
              ...(Number.isFinite(bytes) && bytes > 0 ? { maxUploadBytes: bytes } : {}),
            }),
          });
          await refreshSelf();
        } catch (error) {
          await report(setError, "Réglages non enregistrés", error);
        }
      })();
    });
    extraRow = h("div", { class: "chat-panel__field" }, [
      h("label", {
        class: "config-label",
        for: "chat-discord-guild",
        text: "Serveur à suivre (vide = tous ceux du bot)",
      }),
      h("div", { class: "config-actions" }, [guildInput, saveSettings]),
      h("label", {
        class: "config-label",
        for: "chat-discord-upload",
        text: "Borne d'envoi par fichier (octets)",
      }),
      h("div", { class: "config-actions" }, [uploadInput]),
      h("p", {
        class: "config-helper",
        text:
          "8 Mio par défaut (8 388 608 octets), 25 Mio au maximum (26 214 400 octets, soit " +
          "la taille maximale d'une requête Discord). Un fichier plus gros est refusé AVANT " +
          "tout envoi, et le texte part quand même.",
      }),
    ]);
  }

  // ─── Jeton (commun) ─────────────────────────────────────────────────────
  const tokenInput = h("input", {
    class: "config-input",
    type: "password",
    id: `chat-${platform}-token`,
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "jeton du bot (affiché une seule fois)",
    "aria-label": "Jeton du bot",
  });
  const saveToken = h("button", {
    class: "button button--small",
    type: "button",
    text: "Enregistrer le jeton",
  });
  const tokenState = h("p", { class: "config-helper" });
  /**
   * ⚠️ LOT 36 (L10) : état des jetons PAR BOT (`vue.jetonsBots`, calculé par le
   * serveur depuis le coffre). Un bot sans jeton reste en local : c'est écrit,
   * jamais supposé. Aucune valeur de jeton n'est affichée — seulement « posé »
   * ou « absent » et le NOM du secret à créer.
   */
  const jetonsBotsState = h("p", { class: "config-helper" });
  saveToken.addEventListener("click", () => {
    void (async () => {
      const jeton = tokenInput.value.trim();
      if (jeton === "") {
        await report(
          setError,
          "Jeton vide",
          new Error(
            platform === "discord"
              ? "Copiez le jeton du bot depuis le portail développeur Discord avant de l'enregistrer."
              : "Copiez le jeton du bot depuis Mattermost avant de l'enregistrer.",
          ),
        );
        return;
      }
      try {
        await request(`/api/chat/${platform}/jeton`, {
          method: "POST",
          headers: WRITE_HEADERS,
          body: JSON.stringify({ jeton }),
        });
        // ⚠️ Le champ est vidé IMMÉDIATEMENT : le jeton ne reste pas dans le DOM.
        tokenInput.value = "";
        await refreshSelf();
      } catch (error) {
        await report(setError, "Jeton non enregistré", error);
      }
    })();
  });
  const tokenRow = h("div", { class: "chat-panel__field" }, [
    h("label", { class: "config-label", for: `chat-${platform}-token`, text: "Jeton du bot" }),
    h("div", { class: "config-actions" }, [tokenInput, saveToken]),
    tokenState,
    jetonsBotsState,
    h("p", {
      class: "config-helper",
      text:
        "Le jeton est chiffré dans le coffre de Yuki et n'est PLUS JAMAIS réaffiché : " +
        "s'il est perdu, remplacez-le par un nouveau jeton.",
    }),
  ]);

  const connectButton = h("button", {
    class: "button button--small",
    type: "button",
    text: "Se connecter",
  });
  const connectRow = h("div", { class: "config-actions" }, [connectButton]);
  connectButton.addEventListener("click", () => {
    void (async () => {
      connectButton.disabled = true;
      try {
        const body = {
          ...(urlInput !== null ? { baseUrl: urlInput.value.trim() } : {}),
          ...(tokenInput.value.trim() !== "" ? { jeton: tokenInput.value.trim() } : {}),
        };
        await request(`/api/chat/${platform}/connexion`, {
          method: "POST",
          headers: WRITE_HEADERS,
          body: JSON.stringify(body),
        });
        tokenInput.value = "";
        await refreshSelf();
      } catch (error) {
        await report(setError, "Connexion impossible", error);
      } finally {
        connectButton.disabled = false;
      }
    })();
  });

  const backfillLine = h("p", { class: "config-helper chat-panel__backfill" });
  const bannerLine = h("p", { class: "config-error" });
  bannerLine.hidden = true;
  const channelsList = h("ul", { class: "chat-panel__channels" });

  // ─── Débrancher / Supprimer la connexion (lot 30) ──────────────────────────
  // ⚠️ DEUX actions DISTINCTES, jamais une seule :
  //  · Débrancher = jeton effacé + synchro arrêtée, MIROIR CONSERVÉ (réversible) ;
  //  · Supprimer  = jeton ET miroir effacés (DESTRUCTIF, IRRÉVERSIBLE) — confirmation
  //    FORTE : compteurs affichés + case à cocher explicite (`HolafModal`, jamais
  //    `window.confirm`).
  const disconnectButton = h("button", {
    class: "button button--ghost button--small",
    type: "button",
    text: "Débrancher",
  });
  const removeButton = h("button", {
    class: "button button--stop button--small",
    type: "button",
    text: "Supprimer la connexion",
  });
  const dangerActions = h("div", { class: "config-actions" }, [disconnectButton, removeButton]);
  const dangerRow = h("div", { class: "chat-panel__field" }, [
    h("h3", { class: "config-group__title", text: "Connexion" }),
    dangerActions,
    h("p", {
      class: "config-helper",
      text:
        "« Débrancher » efface le jeton et arrête la synchronisation : les conversations " +
        "déjà importées restent lisibles, et remettre le jeton suffit à repartir. " +
        "« Supprimer la connexion » efface AUSSI ces conversations (action destructive, " +
        "irréversible).",
    }),
  ]);

  /** Vue courante de CETTE plateforme (ce que l'utilisateur vient de lire). */
  function vueCourante() {
    return shared.state?.[platform] ?? {};
  }

  /**
   * Confirmation FORTE d'une suppression : compteurs + CASE À COCHER explicite.
   *
   * ⚠️ Pas un simple « OK » : le bouton destructeur reste DÉSACTIVÉ tant que la case
   * n'est pas cochée (et `onClick` refuse de toute façon), et le texte dit ce qui sera
   * perdu (`texteSuppression`).
   *
   * @returns `true` seulement si l'utilisateur a coché la case puis confirmé.
   */
  async function confirmerSuppression(miroir) {
    if (!modal?.open) {
      // ⚠️ Sans modale, aucune confirmation possible : on REFUSE, on ne dégrade pas en
      // action destructive silencieuse.
      setError(
        "Suppression impossible : la fenêtre de confirmation n'est pas disponible dans " +
          "cette page. Rechargez /config.",
      );
      return false;
    }
    const idCase = `chat-${platform}-confirme-suppression`;
    const laCase = h("input", { type: "checkbox", id: idCase });
    const corps = h("div", { class: "chat-panel__danger" }, [
      h("p", { text: texteSuppression(platform, miroir) }),
      h("p", {
        class: "config-error",
        text:
          "Cette action est IRRÉVERSIBLE : le miroir (les fichiers des conversations) et " +
          "le jeton du bot seront effacés, sans corbeille.",
      }),
      h("label", { class: "config-label", for: idCase }, [laCase, ` ${CONFIRMATION_SUPPRESSION}`]),
    ]);
    return new Promise((resolve) => {
      modal.open({
        title: "Supprimer la connexion",
        size: "sm",
        content: corps,
        closeOnOverlay: false,
        buttons: [
          { text: "Annuler", value: false, type: "cancel", guard: false },
          {
            text: "Supprimer définitivement",
            value: true,
            type: "danger",
            // Double garde : le bouton est désactivé, et le clic refuse tant que la
            // case n'est pas cochée.
            onClick: () => laCase.checked === true,
          },
        ],
        onOpen: (ctrl) => {
          const bouton = ctrl?.footer?.querySelector?.(".holaf-modal-btn-danger") ?? null;
          if (!bouton) return;
          bouton.disabled = true;
          laCase.addEventListener("change", () => {
            bouton.disabled = laCase.checked !== true;
          });
        },
        onClose: (resultat) => resolve(resultat === true),
      });
    });
  }

  disconnectButton.addEventListener("click", () => {
    void (async () => {
      const confirme = modal?.confirm
        ? await modal.confirm("Débrancher la connexion", texteDebranchement(platform, vueCourante().miroir), {
            confirmText: "Débrancher",
          })
        : true;
      if (!confirme) return;
      try {
        await request(`/api/chat/${platform}/connexion`, {
          method: "DELETE",
          headers: WRITE_HEADERS,
        });
        // ⚠️ Le panneau se met à jour : état `off`, champs vidés, compteurs relus.
        tokenInput.value = "";
        await refreshSelf();
      } catch (error) {
        await report(setError, "Débranchement impossible", error);
      }
    })();
  });

  removeButton.addEventListener("click", () => {
    void (async () => {
      const miroir = vueCourante().miroir ?? {};
      const confirme = await confirmerSuppression(miroir);
      if (!confirme) return;
      try {
        await request(`/api/chat/${platform}/miroir`, {
          method: "DELETE",
          headers: WRITE_HEADERS,
          // ⚠️ Le serveur REFUSE sans cette confirmation : un simple DELETE ne suffit
          // jamais à détruire un miroir.
          body: JSON.stringify({ confirmation: true }),
        });
        tokenInput.value = "";
        await refreshSelf();
      } catch (error) {
        await report(setError, "Suppression impossible", error);
      }
    })();
  });

  section.append(
    title,
    intro,
    statusLine,
    reasonLine,
    intentLine,
    ...(activationRow !== null ? [activationRow] : []),
    ...(extraRow !== null ? [extraRow] : []),
    tokenRow,
    connectRow,
    dangerRow,
    backfillLine,
    bannerLine,
    h("h3", { class: "config-group__title", text: "Canaux suivis" }),
    channelsList,
  );

  /** Relit l'état PARTAGÉ et redessine toutes les sections. */
  async function refreshSelf() {
    await refresh();
  }

  function setError(message) {
    statusLine.textContent = message;
  }

  /**
   * Peint l'INTERRUPTEUR de la plateforme à partir de ce que le SERVEUR dit.
   *
   * ⚠️ Il ne s'AFFIRME que sur un booléen (`plateformes.<p>`) : sans cette valeur
   * (état illisible, serveur muet), le bouton reste DÉSACTIVÉ et annonce « État
   * inconnu » — on n'invente ni « activée » ni « désactivée ».
   */
  function majInterrupteur() {
    if (activationButton === null) return;
    const nomPlateforme = platform === "discord" ? "Discord" : "Mattermost";
    const drapeau = shared.state?.plateformes?.[platform];
    if (typeof drapeau === "boolean") {
      activationButton.disabled = false;
      activationButton.setAttribute("aria-pressed", drapeau ? "true" : "false");
      activationButton.textContent = drapeau ? "Activée" : "Désactivée";
      activationState.textContent = drapeau
        ? `${nomPlateforme} : ACTIVÉE pour ce bot — la connexion s'ouvre dès qu'un ` +
          "jeton est enregistré (état ci-dessus)."
        : `${nomPlateforme} : désactivée pour ce bot — aucune connexion n'est ouverte ` +
          "même si un jeton est posé.";
      return;
    }
    activationButton.disabled = true;
    activationButton.setAttribute("aria-pressed", "false");
    activationButton.textContent = "État inconnu";
    activationState.textContent =
      "État de l'interrupteur inconnu : le serveur ne l'a pas rapporté.";
  }

  function render() {
    // ⚠️ L'interrupteur est mis à jour AVANT le reste et MÊME quand la vue de la
    // plateforme manque : sur une lecture en échec (état `null`), un bouton laissé
    // actif afficherait « Désactivée » — un mensonge — et écrirait « on » au clic.
    majInterrupteur();
    const vue = shared.state?.[platform];
    if (!vue) {
      // ⚠️ Le message SPÉCIFIQUE de l'échec de lecture (`setError`) est conservé :
      // le texte générique n'est posé que si la ligne est encore vide.
      if (statusLine.textContent === "") {
        statusLine.textContent =
          platform === "discord"
            ? "État Discord indisponible : redémarrez Yuki."
            : "État Mattermost indisponible : redémarrez Yuki.";
      }
      return;
    }
    const badge = badgeFor({ plateforme: vue.plateforme });
    statusLine.textContent = `${badge.glyph} ${badge.label}`;
    statusLine.title = badge.title;
    const raison = vue.plateforme?.raison;
    reasonLine.hidden = typeof raison !== "string" || raison === "";
    reasonLine.textContent = raison ?? "";

    if (urlInput !== null && document.activeElement !== urlInput) urlInput.value = vue.url ?? "";
    if (guildInput !== null && document.activeElement !== guildInput) {
      guildInput.value = vue.guildId ?? "";
    }
    if (uploadInput !== null && document.activeElement !== uploadInput) {
      uploadInput.value = String(vue.maxUploadBytes ?? "");
    }
    tokenState.textContent = vue.jetonEnregistre
      ? "Un jeton est enregistré (il n'est jamais réaffiché)."
      : "Aucun jeton enregistré : la connexion est impossible tant qu'il manque.";
    jetonsBotsState.textContent = texteJetonsBots(vue.jetonsBots);
    // ⚠️ Une fois enregistré, le champ reste VIDE : on ne pré-remplit jamais un secret.
    tokenInput.value = "";

    // ─── Intent MESSAGE_CONTENT (Discord seulement) ────────────────────────
    if (platform === "discord") {
      const intent = vue.intentMessageContent;
      intentLine.hidden = intent !== false;
      intentLine.textContent = intent === false ? MESSAGE_CONTENT_WARNING : "";
      if (intent === true) {
        intentLine.hidden = false;
        intentLine.className = "config-helper";
        intentLine.textContent = MESSAGE_CONTENT_OK;
      } else if (intent === null) {
        intentLine.hidden = false;
        intentLine.className = "config-helper";
        intentLine.textContent = MESSAGE_CONTENT_UNKNOWN;
      }
    }

    const sync = vue.synchronisation ?? {};
    const backfill = sync.backfill ?? {};
    const parts = [];
    parts.push(
      sync.canauxSuivis !== undefined ? `${sync.canauxSuivis} canal(aux) suivi(s)` : "aucun canal suivi",
    );
    parts.push(
      backfill.fait
        ? `backfill effectué depuis le ${formatDate(backfill.depuis)}`
        : "backfill non terminé",
    );
    parts.push(`${backfill.imports ?? 0} message(s) importé(s)`);
    if (sync.rattrapageActif) parts.push("rattrapage périodique actif (60 s)");
    backfillLine.textContent = parts.join(" · ");
    bannerLine.hidden = backfill.borneAtteinte !== true;
    bannerLine.textContent = BACKFILL_BANNER;

    channelsList.replaceChildren();
    const canaux = Array.isArray(vue.canaux) ? vue.canaux : [];
    if (canaux.length === 0) {
      channelsList.append(h("li", { class: "config-helper", text: "Aucun canal pour l'instant." }));
      return;
    }
    for (const canal of canaux) {
      // ⚠️ Les trois réglages sont LUS, jamais devinés : ce sont les valeurs EFFECTIVES
      // du serveur (défauts appliqués côté serveur, qui diffèrent par plateforme).
      // ⚠️ Le serveur rend déjà la valeur EFFECTIVE ; ce repli n'existe que pour un état
      // incomplet, et il suit le défaut par plateforme (`mention` pour les deux aujourd'hui).
      const mode = canal.replyMode ?? "mention";
      const style = canal.replyStyle ?? "fil";
      const quote = canal.quoteAuthor ?? "non";
      channelsList.append(
        h("li", { class: "chat-panel__channel" }, [
          h("span", { class: "chat-panel__channel-name", text: canal.titre ?? canal.id }),
          h("span", {
            class: "config-helper",
            text:
              ` — ${canal.messageCount ?? 0} message(s) · ${REPLY_MODE_TEXT[mode] ?? mode}` +
              ` · ${REPLY_STYLE_TEXT[style] ?? style} · ${QUOTE_AUTHOR_TEXT[quote] ?? quote}`,
          }),
          canal.historiqueAnterieur
            ? h("span", { class: "config-error", text: " · historique antérieur non importé" })
            : null,
        ]),
      );
    }
  }

  return {
    element: section,
    platform,
    render,
    setError,
    refresh: refreshSelf,
  };
}

/**
 * Texte de l'état des jetons PAR BOT (lot 36, L10).
 *
 * ⚠️ Le NOM du secret (`YUKI_CHAT_<BOT>__<PLATEFORME>`) est affiché, jamais sa
 * valeur : on explique donc exactement ce qu'il reste à créer, sans jamais
 * exposer un secret dans la page.
 *
 * @param {unknown} jetonsBots liste `{ botId, nom, configure }` du serveur.
 * @returns {string} une ligne lisible (vide si l'instance n'en fournit pas).
 */
export function texteJetonsBots(jetonsBots) {
  if (!Array.isArray(jetonsBots) || jetonsBots.length === 0) return "";
  const parts = jetonsBots.map((entree) => {
    const bot = typeof entree?.botId === "string" ? entree.botId : "?";
    const nom = typeof entree?.nom === "string" ? entree.nom : "";
    const pose = entree?.configure === true;
    return `${bot} : ${pose ? "jeton posé" : `aucun jeton (${nom})`}`;
  });
  return `Jetons par bot — ${parts.join(" · ")}`;
}

// ─── JETON D'UN BOT : le NOM du secret (même règle que le serveur) ──────────

/**
 * ⚠️ La RÈGLE de nommage vit dans `jetons-chat-bot.js` (module PUR, sans DOM) :
 * la barre latérale de `/` en a besoin SANS charger ce panneau entier. Elle est
 * ré-exportée ici pour ne pas casser les appelants historiques (et le test qui
 * compare la règle de la page à celle du serveur).
 */
export {
  PREFIXE_SECRET_CHAT,
  nomSecretChatBot,
  nomsSecretsChatBot,
  texteEtatJetonBot,
} from "./jetons-chat-bot.js"


/** Plateformes DISTANTES d'un bot — chacune avec SON interrupteur et SON jeton. */
const PLATEFORMES_BOT = [
  {
    id: "mattermost",
    titre: "Discussions — Mattermost",
    intro:
      "Le bot se connecte à Mattermost avec SON jeton : il lit les canaux dont il est " +
      "membre (deux semaines d'historique, 1 000 messages par canal au plus).",
  },
  {
    id: "discord",
    titre: "Discussions — Discord",
    intro:
      "Le bot se connecte à Discord avec SON jeton : il lit les salons TEXTE des " +
      "serveurs où il est présent (deux semaines d'historique, 1 000 messages au plus).",
  },
];

/**
 * Phrase d'honnêteté sur l'état de CE bot : ce qu'on sait, et ce qu'on ne sait pas.
 *
 * ⚠️ L'état de connexion en direct (`connecté` / `erreur`) n'est exposé par le
 * serveur QUE pour le bot de la pile (`GET /api/chat/status`) : il n'existe aucune
 * route d'état par bot. On le DIT, au lieu de laisser croire à un état inconnu
 * présenté comme « non configuré ».
 */
export function texteEtatConnexionBot(demarre) {
  // ⚠️ TEXTE CORRIGÉ (lot 48) : l'ancien disait « un jeton ajouté maintenant sera
  // pris en compte à son prochain démarrage » — c'était le mensonge qui a produit
  // le bug « j'active Mattermost, le bot reste absent ». Activer, désactiver,
  // changer l'URL ou le jeton sont désormais appliqués IMMÉDIATEMENT, et l'état
  // réel (connecté / hors ligne + raison) est affiché plus bas dans ce panneau.
  const demarrage =
    demarre === true
      ? "Le bot tourne : activer une plateforme, changer son adresse ou son jeton " +
        "ouvre (ou rouvre) la connexion IMMÉDIATEMENT — aucun redémarrage."
      : demarre === false
        ? "Le bot est arrêté : ce panneau reste ÉDITABLE (on configure un bot arrêté), " +
          "et ces réglages s'appliqueront à son démarrage."
        : "Ces réglages sont appliqués dès leur enregistrement.";
  return (
    `${demarrage} L'état réel de la connexion (connecté / hors ligne, et POURQUOI) ` +
    "est affiché ci-dessous, tel que le serveur le mesure."
  );
}

/**
 * Phrase d'ÉTAT RÉEL d'une plateforme d'un bot — ce que le serveur mesure.
 *
 * ⚠️ « HORS LIGNE » N'EST PAS « désactivée » : dans Mattermost, la présence du bot
 * suit la connexion WebSocket. Un bot ACTIVÉ mais hors ligne est donc le signe
 * qu'aucune connexion n'est ouverte — c'est exactement le symptôme signalé
 * (« on aurait dit qu'il était aux chiottes »). On le dit, et on dit POURQUOI.
 *
 * @param {string} id `mattermost` | `discord`.
 * @param {object|null} vue état serveur de cette plateforme (`plateformes[id]`).
 * @returns {string} phrase à afficher (jamais vide).
 */
export function texteConnexionPlateforme(id, vue) {
  const nom = id === "discord" ? "Discord" : "Mattermost";
  if (vue === null || typeof vue !== "object") {
    return `${nom} : état de connexion inconnu (cette instance ne l'expose pas).`;
  }
  const etat = typeof vue.etat === "string" ? vue.etat : "inconnu";
  const raison = typeof vue.raison === "string" ? vue.raison.trim() : "";
  const canaux = Number.isFinite(vue.canaux) ? vue.canaux : null;
  if (vue.active !== true) {
    return `${nom} : DÉSACTIVÉE pour ce bot — aucune connexion n'est ouverte (état de l'interrupteur, pas une panne).`;
  }
  if (etat === "on") {
    if (canaux === 0) {
      return (
        `${nom} : connectée, mais ce bot ne voit AUCUN canal. Vérifiez qu'il a bien ` +
        "été ajouté à un canal (Mattermost → équipe → Ajouter des membres), puis " +
        "utilisez « Resynchroniser les canaux »."
      );
    }
    return `${nom} : connectée${canaux === null ? "" : ` — ${canaux} canal(aux) suivi(s)`}.`;
  }
  if (etat === "connexion") {
    return (
      `${nom} : connexion EN COURS${raison === "" ? "" : ` — ${raison}`}. ` +
      "La liste des canaux se remplit après la connexion."
    );
  }
  // `off` alors que l'interrupteur est allumé : la connexion n'a pas pu s'ouvrir.
  return (
    `${nom} : activée mais HORS LIGNE (aucune connexion ouverte). ` +
    (raison === ""
      ? "Aucune raison rapportée : vérifiez l'adresse du serveur et le jeton de ce bot."
      : `Raison : ${raison}`)
  );
}

/**
 * Panneau « Plateformes » d'un bot AUTRE que celui de la pile (`/bots?b=<id>`).
 *
 * ⚠️ ÉCRITURES, toutes vers CE bot :
 *  - `chat.mattermost.enabled`, `chat.discord.enabled`, `chat.discord.guildId`,
 *    `chat.discord.maxUploadBytes` → `PUT /api/bots/<id>/config` (clés `scope:
 *    bot`). ⚠️ `chat.mode` n'est PLUS écrit ici : c'est un choix exclusif retiré
 *    (il coupait les plateformes non choisies) ;
 *  - le jeton → `POST /api/secrets` au nom `YUKI_CHAT_<BOT>__<PLATEFORME>`.
 * ⚠️ AUCUNE route d'instance `/api/chat/**` n'est appelée ici : elles écrivent dans
 * l'overlay et le jeton du bot de la PILE (`yuki`). C'est le bug le plus grave que
 * ce panneau pouvait causer, et la raison d'être de cette branche.
 *
 * @param {object} deps mêmes dépendances que `initChatPanel`, plus `botId`,
 *   `botDuRun`, `botNom` et `botDemarre` (`GET /api/bots` → `execution.demarre`).
 */
export function initChatPanelBot(deps) {
  const root = deps.root;
  if (!root) throw new Error("initChatPanelBot : racine absente");
  const modal = deps.HolafModal ?? null;
  const doFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const onFirstRender = typeof deps.onFirstRender === "function" ? deps.onFirstRender : null;
  const botId = String(deps.botId);
  const botNom =
    typeof deps.botNom === "string" && deps.botNom !== "" ? deps.botNom : botId;
  const botDemarre = deps.botDemarre === true;
  const chemin = cheminConfigBot(botId);

  /** État LU (jamais deviné) : valeurs effectives du bot + noms du coffre. */
  const etat = {
    active: { mattermost: false, discord: false },
    /** État de connexion RÉEL par plateforme (`plateformes` du serveur, ou `null`). */
    plateformes: null,
    guildId: "",
    maxUploadBytes: "",
    // ⚠️ ADRESSE DU SERVEUR MATTERMOST DE CE BOT (`chat.mattermost.url`, portée
    // `bot`). Vide = « non configurée » : un fait affiché, jamais une erreur.
    url: "",
    noms: new Set(),
    coffreConfigure: true,
    erreur: "",
    statut: "",
  };
  let premierRenduFait = false;
  function signalerPremierRendu() {
    if (premierRenduFait) return;
    premierRenduFait = true;
    onFirstRender?.();
  }

  async function request(url, init) {
    const response = await doFetch(url, init);
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (!response.ok) {
      const error = new Error(data?.message ?? `HTTP ${response.status}`);
      error.data = data;
      throw error;
    }
    return data;
  }

  async function report(titre, error) {
    const message = apiMessage(error, "erreur inconnue");
    if (modal?.alert) await modal.alert(titre, message, { okText: "Compris" });
    else etat.statut = `${titre} — ${message}`;
  }

  // ─── En-tête : à QUI appartient ce panneau ───────────────────────────────
  const titre = h("h2", {
    class: "config-group__title",
    text: `Plateformes de ${botNom}`,
  });
  const identite = h("p", {
    class: "config-helper",
    text:
      `Ces réglages appartiennent à « ${botNom} » (identifiant ${botId}) : ils sont ` +
      "enregistrés pour ce bot, jamais pour celui de la pile.",
  });

  // ─── ① Plateformes : DEUX INTERRUPTEURS INDÉPENDANTS ─────────────────────
  // ⚠️ Ce n'est PLUS un menu déroulant exclusif (`chat.mode`) : choisir « Local »
  // COUPAIT Mattermost et Discord (régression signalée). Un bot est joignable
  // sur PLUSIEURS plateformes EN MÊME TEMPS.
  // ⚠️ Le LOCAL n'est pas un choix : il est TOUJOURS disponible, donc il n'a pas
  // d'interrupteur — un interrupteur « local » laisserait croire qu'on peut le
  // couper, ce qui était précisément le bug.
  const localToujours = h("p", {
    class: "config-helper",
    text:
      "Le LOCAL n'est pas une option : ce bot répond toujours dans ses conversations " +
      "Yuki. Les deux interrupteurs ci-dessous AJOUTENT une plateforme, ils ne " +
      "remplacent rien.",
  });

  /** Interrupteur d'une plateforme : bouton + état lisible + statut d'écriture. */
  function interrupteurPlateforme(plateforme) {
    const bouton = h("button", {
      class: "button button--small",
      type: "button",
      id: `chat-bot-${plateforme}-enabled`,
      "aria-pressed": "false",
      text: "Désactivée",
    });
    const etatTexte = h("p", { class: "config-helper" });
    const statut = h("p", { class: "config-helper", role: "status" });
    bouton.addEventListener("click", () => {
      void (async () => {
        const actif = bouton.getAttribute("aria-pressed") === "true";
        bouton.disabled = true;
        statut.textContent = "Enregistrement…";
        try {
          await request(chemin, {
            method: "PUT",
            headers: BOT_WRITE_HEADERS,
            body: JSON.stringify({ [`chat.${plateforme}.enabled`]: actif ? "off" : "on" }),
          });
          statut.textContent = actif
            ? `${plateforme === "discord" ? "Discord" : "Mattermost"} désactivée pour ${botNom}.`
            : `${plateforme === "discord" ? "Discord" : "Mattermost"} activée pour ${botNom}.`;
          await refresh();
        } catch (error) {
          statut.textContent = "";
          await report("Plateforme non enregistrée", error);
        } finally {
          bouton.disabled = false;
        }
      })();
    });
    return { bouton, etatTexte, statut };
  }
  const interrupteurs = {
    mattermost: interrupteurPlateforme("mattermost"),
    discord: interrupteurPlateforme("discord"),
  };

  // ─── ② Jeton + réglages propres, une section par plateforme ─────────────
  const sections = PLATEFORMES_BOT.map((plateforme) => {
    const jetonInput = h("input", {
      class: "config-input",
      type: "password",
      id: `chat-bot-${plateforme.id}-jeton`,
      autocomplete: "new-password",
      spellcheck: "false",
      placeholder: "jeton du bot (jamais réaffiché)",
      "aria-label": `Jeton ${plateforme.id} de ${botNom}`,
    });
    const saveJeton = h("button", {
      class: "button button--small",
      type: "button",
      text: "Enregistrer le jeton",
    });
    const jetonEtat = h("p", { class: "config-helper" });
    const jetonStatut = h("p", { class: "config-helper", role: "status" });
    saveJeton.addEventListener("click", () => {
      void (async () => {
        const jeton = jetonInput.value.trim();
        if (jeton === "") {
          jetonStatut.textContent =
            "Collez d'abord le jeton de ce bot (il est chiffré dans le coffre).";
          return;
        }
        saveJeton.disabled = true;
        jetonStatut.textContent = "Enregistrement…";
        try {
          await request("/api/secrets", {
            method: "POST",
            headers: BOT_WRITE_HEADERS,
            body: JSON.stringify({
              name: nomSecretChatBot(botId, plateforme.id),
              value: jeton,
              label: `Jeton ${plateforme.id} du bot ${botId}`,
            }),
          });
          // ⚠️ Le champ est vidé IMMÉDIATEMENT : le jeton ne reste pas dans le DOM.
          jetonInput.value = "";
          jetonStatut.textContent = "Jeton enregistré : il ne sera plus jamais affiché.";
          await refresh();
        } catch (error) {
          jetonStatut.textContent = "";
          await report("Jeton non enregistré", error);
        } finally {
          saveJeton.disabled = false;
        }
      })();
    });

    const inter = interrupteurs[plateforme.id];

    const enfants = [
      h("h2", { class: "config-group__title", text: plateforme.titre }),
      h("p", { class: "config-helper", text: plateforme.intro }),
      // ① L'INTERRUPTEUR d'abord : un jeton sans interrupteur allumé ne se
      // connecte pas, c'est donc la première chose à décider.
      h("div", { class: "chat-panel__field" }, [
        h("label", {
          class: "config-label",
          for: `chat-bot-${plateforme.id}-enabled`,
          text: "Plateforme activée",
        }),
        h("div", { class: "config-actions" }, [inter.bouton]),
        inter.etatTexte,
        inter.statut,
      ]),
      h("div", { class: "chat-panel__field" }, [
        h("label", {
          class: "config-label",
          for: `chat-bot-${plateforme.id}-jeton`,
          text: "Jeton du bot",
        }),
        h("div", { class: "config-actions" }, [jetonInput, saveJeton]),
        jetonEtat,
        jetonStatut,
        h("p", {
          class: "config-helper",
          text:
            "Le jeton est chiffré dans le coffre de Yuki sous le nom propre à ce bot : " +
            "il n'est plus jamais réaffiché.",
        }),
      ]),
    ];

    // Options PROPRES au bot (Discord) : serveur suivi et borne d'envoi.
    let guildInput = null;
    let uploadInput = null;
    // Options PROPRES au bot (Mattermost) : ADRESSE DU SERVEUR. Mattermost est
    // auto-hébergé — sans ce champ, aucun bot ne pouvait viser son instance
    // (l'URL globale du miroir ne distinguait pas deux bots).
    let urlInput = null;
    const optionsStatut = h("p", { class: "config-helper", role: "status" });
    // ⚠️ ÉTAT de l'adresse, pas une erreur : vide = « non configurée » (ce bot
    // reprend alors l'adresse commune, et si elle est vide aussi, la connexion
    // est refusée explicitement — jamais une URL devinée).
    const urlEtat = h("p", { class: "config-helper" });
    if (plateforme.id === "mattermost") {
      urlInput = h("input", {
        class: "config-input",
        type: "url",
        id: "chat-bot-mattermost-url",
        autocomplete: "off",
        spellcheck: "false",
        placeholder: "https://mattermost.exemple.fr",
        "aria-label": `Adresse du serveur Mattermost de ${botNom}`,
      });
      const saveUrl = h("button", {
        class: "button button--small",
        type: "button",
        text: "Enregistrer l'adresse",
      });
      saveUrl.addEventListener("click", () => {
        void (async () => {
          // ⚠️ La validation qui COMPTE est côté serveur (`httpUrl` du schéma) :
          // ce refus-ci n'est qu'un confort, un PUT direct la contournerait.
          const adresse = urlInput.value.trim();
          if (adresse !== "" && !/^https?:\/\/[^\s/]+/.test(adresse)) {
            optionsStatut.textContent =
              "L'adresse doit être complète et commencer par http:// ou https:// " +
              "(par exemple https://mattermost.exemple.fr, sans barre finale).";
            return;
          }
          saveUrl.disabled = true;
          optionsStatut.textContent = "Enregistrement…";
          try {
            await request(chemin, {
              method: "PUT",
              headers: BOT_WRITE_HEADERS,
              body: JSON.stringify({ "chat.mattermost.url": adresse }),
            });
            optionsStatut.textContent =
              adresse === ""
                ? "Adresse effacée : ce bot reprend l'adresse commune (celle de " +
                  "/config → Conversation)."
                : "Adresse du serveur Mattermost enregistrée pour ce bot.";
            await refresh();
          } catch (error) {
            optionsStatut.textContent = "";
            await report("Adresse non enregistrée", error);
          } finally {
            saveUrl.disabled = false;
          }
        })();
      });
      enfants.push(
        h("div", { class: "chat-panel__field" }, [
          h("h3", { class: "config-group__title", text: "Options de ce bot" }),
          h("div", { class: "config-row" }, [
            h("label", {
              class: "config-label",
              for: "chat-bot-mattermost-url",
              text: "Adresse du serveur Mattermost",
            }),
            urlInput,
          ]),
          h("div", { class: "config-actions" }, [saveUrl]),
          h("p", {
            class: "config-helper",
            text:
              "https://mattermost.exemple.fr — sans barre finale. Mattermost est " +
              "auto-hébergé : chaque bot peut viser SON instance. Vide = pas d'adresse " +
              "propre à ce bot : l'adresse commune de /config → Conversation s'applique " +
              "(aucune URL n'est devinée).",
          }),
          urlEtat,
          optionsStatut,
        ]),
      );
    }
    if (plateforme.id === "discord") {
      guildInput = h("input", {
        class: "config-input",
        type: "text",
        id: "chat-bot-discord-guild",
        autocomplete: "off",
        spellcheck: "false",
        placeholder: "identifiant du serveur (vide = tous)",
        "aria-label": "Serveur Discord suivi",
      });
      uploadInput = h("input", {
        class: "config-input",
        type: "number",
        min: "1",
        id: "chat-bot-discord-upload",
        autocomplete: "off",
        "aria-label": "Taille maximale d'un fichier envoyé (octets)",
      });
      const saveOptions = h("button", {
        class: "button button--small",
        type: "button",
        text: "Enregistrer les options",
      });
      saveOptions.addEventListener("click", () => {
        void (async () => {
          const octets = Number(uploadInput.value);
          if (!Number.isInteger(octets) || octets < 1) {
            optionsStatut.textContent =
              "La borne d'envoi doit être un nombre entier d'octets (au moins 1).";
            return;
          }
          saveOptions.disabled = true;
          optionsStatut.textContent = "Enregistrement…";
          try {
            await request(chemin, {
              method: "PUT",
              headers: BOT_WRITE_HEADERS,
              body: JSON.stringify({
                "chat.discord.guildId": guildInput.value.trim(),
                "chat.discord.maxUploadBytes": octets,
              }),
            });
            optionsStatut.textContent = "Options Discord de ce bot enregistrées.";
            await refresh();
          } catch (error) {
            optionsStatut.textContent = "";
            await report("Options non enregistrées", error);
          } finally {
            saveOptions.disabled = false;
          }
        })();
      });
      enfants.push(
        h("div", { class: "chat-panel__field" }, [
          h("h3", { class: "config-group__title", text: "Options de ce bot" }),
          h("div", { class: "config-row" }, [
            h("label", {
              class: "config-label",
              for: "chat-bot-discord-guild",
              text: "Serveur suivi",
            }),
            guildInput,
          ]),
          h("div", { class: "config-row" }, [
            h("label", {
              class: "config-label",
              for: "chat-bot-discord-upload",
              text: "Taille maximale d'un fichier envoyé (octets)",
            }),
            uploadInput,
          ]),
          h("div", { class: "config-actions" }, [saveOptions]),
          optionsStatut,
        ]),
      );
    }

    return {
      id: plateforme.id,
      element: h("section", { class: "config-group" }, enfants),
      jetonEtat,
      guildInput,
      uploadInput,
      urlInput,
      urlEtat,
    };
  });

  // ─── ③ Ce qu'on sait de l'état RÉEL (mesuré par le serveur) ─────────────
  const etatConnexion = h("p", { class: "config-helper", text: texteEtatConnexionBot(botDemarre) });
  /**
   * ⚠️ ÉTAT DE CONNEXION PAR PLATEFORME (`GET /api/bots/<id>/config` →
   * `plateformes`). Sans ce bloc, un bot « absent » restait indescriptible :
   * l'utilisateur ne pouvait ni voir l'échec ni savoir qu'il fallait redémarrer.
   */
  const etatsConnexion = {
    mattermost: h("p", { class: "config-helper", id: "chat-bot-mattermost-connexion" }),
    discord: h("p", { class: "config-helper", id: "chat-bot-discord-connexion" }),
  };
  const resyncStatut = h("p", { class: "config-helper", role: "status" });
  const resyncButton = h("button", {
    class: "button button--small",
    type: "button",
    id: "chat-bot-resynchroniser",
    text: "Resynchroniser les canaux",
  });
  resyncButton.addEventListener("click", () => {
    void (async () => {
      resyncButton.disabled = true;
      resyncStatut.textContent = "Resynchronisation en cours…";
      try {
        const reponse = await request(`/api/bots/${encodeURIComponent(botId)}/plateformes`, {
          method: "POST",
          headers: BOT_WRITE_HEADERS,
        });
        const canaux = reponse?.resynchronisation?.canaux;
        resyncStatut.textContent =
          typeof reponse?.raison === "string"
            ? reponse.raison
            : `Resynchronisé : ${Number.isFinite(canaux) ? canaux : 0} canal(aux) dans le miroir de ce bot.`;
        await refresh();
      } catch (error) {
        resyncStatut.textContent = "";
        await report("Resynchronisation impossible", error);
      } finally {
        resyncButton.disabled = false;
      }
    })();
  });
  const erreurLecture = h("p", { class: "config-error" });
  erreurLecture.hidden = true;

  const limites = h("p", {
    class: "config-helper",
    text:
      "Limites assumées : l'adresse du serveur Mattermost se règle ICI, pour ce bot " +
      "(`chat.mattermost.url`) ; une adresse invalide est refusée par le serveur, pas " +
      "seulement par le navigateur. Les demandes d'APPROBATION ne sont pas relayées " +
      "dans un canal.",
  });

  /**
   * Phrase d'HONNÊTETÉ d'un interrupteur, à partir des deux faits LUS.
   *
   * ⚠️ Les deux incohérences sont dites, jamais tues : « allumée sans jeton »
   * n'ouvre aucune connexion, et « jeton posé, plateforme désactivée » est le cas
   * le plus trompeur — un jeton seul n'active RIEN.
   */
  function texteInterrupteur(id, actif, jetonPose) {
    const nom = id === "discord" ? "Discord" : "Mattermost";
    if (actif && !jetonPose) {
      return (
        `${nom} : ACTIVÉE, mais aucun jeton n'est enregistré pour ce bot — ` +
        "aucune connexion ne sera ouverte."
      );
    }
    if (!actif && jetonPose) {
      return `${nom} : jeton posé, plateforme DÉSACTIVÉE — elle ne se connecte pas.`;
    }
    // ⚠️ « à son démarrage » était faux depuis toujours côté utilisateur : la
    // connexion s'ouvre MAINTENANT (lot 48). On ne promet que ce qui est vrai.
    return actif
      ? `${nom} : ACTIVÉE — la connexion s'ouvre dès l'enregistrement (état ci-dessous).`
      : `${nom} : désactivée.`;
  }

  /** Le bot a-t-il un jeton pour cette plateforme ? (nom par bot, jamais la valeur). */
  function jetonPose(id) {
    return nomsSecretsChatBot(botId, id).some((nom) => etat.noms.has(nom));
  }

  function render() {
    for (const id of ["mattermost", "discord"]) {
      const inter = interrupteurs[id];
      const actif = etat.active[id] === true;
      inter.bouton.setAttribute("aria-pressed", actif ? "true" : "false");
      inter.bouton.textContent = actif ? "Activée" : "Désactivée";
      inter.etatTexte.textContent = texteInterrupteur(id, actif, jetonPose(id));
    }
    for (const section of sections) {
      section.jetonEtat.textContent = texteEtatJetonBot(
        botId,
        section.id,
        etat.noms,
        etat.coffreConfigure,
      );
      if (section.guildInput !== null && document.activeElement !== section.guildInput) {
        section.guildInput.value = etat.guildId;
      }
      if (section.uploadInput !== null && document.activeElement !== section.uploadInput) {
        section.uploadInput.value = etat.maxUploadBytes;
      }
      if (section.urlInput !== null && document.activeElement !== section.urlInput) {
        section.urlInput.value = etat.url;
      }
      if (section.urlEtat !== null) {
        section.urlEtat.textContent =
          etat.url === ""
            ? "Adresse du serveur : NON CONFIGURÉE pour ce bot — l'adresse commune de " +
              "/config → Conversation s'applique si elle est renseignée."
            : `Adresse du serveur de ce bot : ${etat.url}`;
      }
    }
    for (const id of ["mattermost", "discord"]) {
      etatsConnexion[id].textContent = texteConnexionPlateforme(
        id,
        etat.plateformes === null ? null : etat.plateformes[id],
      );
    }
    const messages = [etat.erreur, etat.statut].filter((texte) => texte !== "");
    erreurLecture.hidden = messages.length === 0;
    erreurLecture.textContent = messages.join(" · ");
  }

  async function refresh() {
    const erreurs = [];
    try {
      const config = await request(chemin, { headers: READ_HEADERS, cache: "no-store" });
      const champs = config?.fields ?? {};
      // ⚠️ Les INTERRUPTEURS sont lus, jamais devinés : une valeur absente ou
      // inattendue vaut `off` (le défaut du schéma).
      etat.active = {
        mattermost: champs["chat.mattermost.enabled"]?.value === "on",
        discord: champs["chat.discord.enabled"]?.value === "on",
      };
      etat.guildId = String(champs["chat.discord.guildId"]?.value ?? "");
      etat.maxUploadBytes = String(champs["chat.discord.maxUploadBytes"]?.value ?? "");
      // ⚠️ Adresse Mattermost de CE bot : valeur EFFECTIVE (défaut vide du schéma).
      etat.url = String(champs["chat.mattermost.url"]?.value ?? "");
      // ⚠️ ÉTAT RÉEL : le serveur mesure la connexion (adaptateur présent, socket
      // ouvert, canaux suivis). `null` = cette instance ne l'expose pas — on ne
      // prétend alors RIEN (aucun « connecté » inventé).
      etat.plateformes =
        config !== null && typeof config === "object" ? (config.plateformes ?? null) : null;
    } catch (error) {
      erreurs.push(`configuration de ce bot illisible : ${apiMessage(error, "erreur inconnue")}`);
    }
    try {
      const secrets = await request("/api/secrets", { headers: READ_HEADERS, cache: "no-store" });
      etat.coffreConfigure = secrets?.configured !== false;
      const entrees = Array.isArray(secrets?.entries) ? secrets.entries : [];
      etat.noms = new Set(
        entrees.map((entree) => String(entree?.name ?? "")).filter((nom) => nom !== ""),
      );
    } catch (error) {
      etat.coffreConfigure = false;
      erreurs.push(`coffre illisible : ${apiMessage(error, "erreur inconnue")}`);
    }
    etat.erreur = erreurs.join(" · ");
    render();
    signalerPremierRendu();
  }

  root.replaceChildren(
    titre,
    identite,
    localToujours,
    ...sections.map((s) => s.element),
    h("div", { class: "config-group" }, [
      h("h2", { class: "config-group__title", text: "État réel des connexions" }),
      etatConnexion,
      etatsConnexion.mattermost,
      etatsConnexion.discord,
      h("div", { class: "config-actions" }, [resyncButton]),
      h("p", {
        class: "config-helper",
        text:
          "Un canal où le bot vient d'être ajouté apparaît après cette resynchronisation " +
          "(ou automatiquement, dès que Mattermost signale son adhésion).",
      }),
      resyncStatut,
    ]),
    erreurLecture,
    limites,
  );
  render();
  void refresh();
  return { element: root, refresh };
}
