// Yuki — UI minimale (vanilla, sans build).
//
// Reçoit les événements du gateway via WebSocket, applique strictement le
// curseur `seq` (ni trou ni doublon) et réinitialise son rendu à partir d'un
// `snapshot` lorsque la fenêtre de rejeu est dépassée ou à la reconnexion.

import { getTheme, initTheme, setTheme } from "./theme.js";
import { HolafFetch } from "./vendor/holaf/holaf-fetch.js";
import { avatarSrc, initAvatar } from "./avatar.js";
import { createMarkdownRenderer } from "./markdown.js";
import { decodeTtsFrame } from "./tts-frames.js";
import { createTtsPlayer } from "./tts-player.js";
import { createTtsPreference, resolveSpeechState } from "./tts-preference.js";
import { HolafModal } from "./vendor/holaf/holaf-modal.js";
import {
  createNotificationsControl,
  initPresenceTracking,
  registerServiceWorker,
} from "./push.js";
import { conversationTitle, initSessionsPanel } from "./sessions-panel.js";
import { botDeLaPage, champBot } from "./bot-conversation.js";
import { initBotSwitcher } from "./bot-switcher.js";
import { urlReglagesBot } from "./bot-switcher-modele.js";
import {
  creationRefusal,
  fetchChatStatus,
} from "./chat-mode.js";
import { fetchEtatPlateformes } from "./plateformes-bot.js";
import {
  UNREAD_STORAGE_KEY,
  addUnread,
  clearUnread,
  parseUnread,
  pruneUnread,
  serializeUnread,
  shouldMarkUnread,
} from "./unread.js";
import { initSidebarAgents, agentLabel } from "./sidebar-agents.js";
import { unlockAgentWithPassword } from "./password-modal.js";
import { createApprovalLayer } from "./approval-window.js";
import { createScrollToBottom } from "./scroll-button.js";
import { createRecapDedicated } from "./recap-dedicated.js";
import { createSessionActions } from "./session-actions.js";
import { createReactionControl } from "./reactions.js";
import { iconNode } from "./icons.js";
import { MOBILE_MEDIA_QUERY, initMobileNav } from "./mobile-nav.js";
import { createScreenshotBlocks, formatBytes } from "./screenshot-block.js";
import { createAckBlocks } from "./ack-block.js";
import { createToolChips } from "./tool-chip.js";
import { createErrorCards } from "./error-card.js";
import { createImageBlocks } from "./image-block.js";
import { createImageLightbox } from "./lightbox.js";
import {
  createFileBlocks,
  createFileCard,
  formatFileMarker,
  parseMessageFiles,
} from "./file-block.js";
import { filesFromClipboard } from "./clipboard-files.js";
import { createSubagentActivity } from "./subagent-activity.js";
import { createThinkingBlocks } from "./thinking.js";
import {
  JOB_FINISHED_HOLD_MS,
  JOB_TICK_MS,
  THINKING_LABEL,
  describeActivity,
} from "./activity.js";
import { liveRunMetricsText, runMetricsText } from "./run-stats.js";
import { initSourcesNotifications } from "./notifications-panel.js";
import {
  dayKeyOf as cleDeJour,
  formatDayFr,
  formatHourFr,
  setTimeZone,
} from "./horodatage.js";

// Thème (dropdown + bascule) : applique le choix persisté ou le réglage
// système, et câble les contrôles de la topbar.
initTheme();

/* AVATAR de Yuki : l'état vient du serveur (`GET /api/avatar`) et s'applique
 * aux emplacements de la coquille (barre du haut, état vide) ainsi qu'au
 * favicon. Sans avatar, rien ne change : le monogramme du bot reste affiché. */
let avatarBotPrincipal = null;
void initAvatar({ HolafFetch }).then(({ meta }) => {
  avatarBotPrincipal = avatarSrc(meta);
});

/* SÉLECTEUR DE BOTS DE LA BARRE DU HAUT (lot 37) — la demande INITIALE du
 * multi-bot : l'avatar devient un bouton qui liste les bots (état réel, bouton
 * « Démarrer »), bascule la conversation (`?b=<slug>`) et ajoute un bot.
 *
 * ⚠️ Une lecture au chargement, pour savoir si l'instance a PLUSIEURS bots : en
 * téléphone, c'est ce qui décide de révéler la marque (`body.has-bot-switcher`).
 * Une instance mono-bot sans avatar garde exactement la barre d'avant. */
const botSwitcher = initBotSwitcher({
  button: document.getElementById("bot-switcher-btn"),
  panel: document.getElementById("bot-switcher-panel"),
  list: document.getElementById("bot-switcher-list"),
  // LOT 38/39 — les ONGLETS de bots de la barre du haut (un clic = bascule).
  barEl: document.getElementById("bot-bar"),
  resumeEl: document.getElementById("bot-switcher-resume"),
  statusEl: document.getElementById("bot-switcher-status"),
  addButton: document.getElementById("bot-switcher-add"),
  closeButton: document.getElementById("bot-switcher-close"),
  // ⚠️ LOT 39 — PLUS DE NOM ISOLÉ : chaque nom vit DANS son onglet
  // (`.bot-bar__nom`), à droite de sa tête. L'ancien `#bot-switcher-nom`
  // produisait « Yuki » détaché après les têtes des autres bots.
  HolafModal,
  // ⚠️ `/avatar` ne sert QUE l'avatar du bot du RUN (celui du runtime) :
  // l'image est reprise telle quelle, jamais inventée pour un autre bot.
  avatarPrincipal: () => avatarBotPrincipal,
});
void botSwitcher.rafraichir().then(() => majLienReglagesBot());

const CLIENT_VERSION = "1";
const MAX_RECONNECT_DELAY_MS = 8000;

const els = {
  chat: document.getElementById("chat"),
  conversation: document.getElementById("conversation"),
  input: document.getElementById("input"),
  send: document.getElementById("send"),
  stop: document.getElementById("stop"),
  emptyNew: document.getElementById("empty-new"),
  /** Phrase d'aide de l'état vide (réécrite quand le mode distant n'a rien à montrer). */
  emptyHint: document.querySelector("#empty-state .empty-state__hint"),
  connection: document.getElementById("connection"),
  /**
   * ÉTAT de la conversation (libellé en français LISIBLE). Le NOM du bot n'est
   * plus dans l'en-tête (lot 40) : il vit dans l'onglet de son bot, à gauche.
   */
  sessionState: document.getElementById("session-state"),
  pendingBadge: document.getElementById("pending-badge"),
  queued: document.getElementById("queued"),
  thinking: document.getElementById("thinking"),
  jobActivity: document.getElementById("job-activity"),
  ttsToggle: document.getElementById("tts-toggle"),
  ttsStatus: document.getElementById("tts-status"),
  attach: document.getElementById("attach"),
  fileInput: document.getElementById("file-input"),
  pendingFiles: document.getElementById("pending-files"),
  sourcesNotifsToggle: document.getElementById("sources-notifs-toggle"),
  sourcesNotifsCount: document.getElementById("sources-notifs-count"),
  sourcesNotifsLayer: document.getElementById("sources-notifs-layer"),
  sourcesNotifsPanel: document.getElementById("sources-notifs-panel"),
  sourcesNotifsList: document.getElementById("sources-notifs-list"),
  sourcesNotifsSummary: document.getElementById("sources-notifs-summary"),
  sourcesNotifsReadAll: document.getElementById("sources-notifs-readall"),
  sourcesNotifsClose: document.getElementById("sources-notifs-close"),
};

let socket = null;
let lastSeq = 0;
let sessionId = null;
let currentAssistant = null;
let currentRenderer = null;
let resumePending = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let clientMsgCounter = 0;
/**
 * ÉTAT COURANT du fil, tel que les contrôles qui n'ont pas de trame à eux en ont
 * besoin (la carte d'erreur : une relance n'a de sens que tour au repos et
 * connecté). Tenu par `setSessionState` / `setConnection`, seuls funnels d'écriture.
 */
let etatSession = "idle";
let enLigne = false;

/* ─── Notifications (PWA + Web Push) ──────────────────────────────────────
 * Le service worker est enregistré dès l'ouverture (l'interface devient
 * installable) ; le bouton de topbar gère l'abonnement de CET appareil, toujours
 * à la demande de l'utilisateur. Le clic d'une notification rouvre la
 * conversation concernée (`/?session=<id>`), que l'on adopte ci-dessous. */
const notifControl = createNotificationsControl({
  button: document.getElementById("notif-toggle"),
  onError: (message) => {
    void HolafModal.alert("Notifications", message, { okText: "Compris" });
  },
});
void registerServiceWorker().then(() => notifControl.refresh());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void notifControl.refresh();
});

/* ─── Notifications des SOURCES (veille, messagerie, n'importe quel programme)
 * Les messages de sources ne sont JAMAIS des bulles dans un fil : ils s'empilent
 * dans cette section, avec leur état et la réponse de Yuki. Le bouton de l'en-tête
 * porte le compteur de non-lus. « Continuer dans une conversation » est le SEUL
 * bouton qui crée/ouvre un fil : sans ce clic, aucune conversation n'existe.
 * La boîte est relue périodiquement (le serveur reste la source de vérité) et à
 * chaque retour au premier plan. */
const sourcesNotifications = initSourcesNotifications({
  button: els.sourcesNotifsToggle,
  count: els.sourcesNotifsCount,
  layer: els.sourcesNotifsLayer,
  panel: els.sourcesNotifsPanel,
  list: els.sourcesNotifsList,
  summary: els.sourcesNotifsSummary,
  readAllButton: els.sourcesNotifsReadAll,
  closeButton: els.sourcesNotifsClose,
  HolafModal,
  // Bascule EXPLICITE vers la conversation que le serveur vient de créer/ouvrir.
  onOpenConversation: (sessionId) => {
    sourcesNotifications.close();
    sendRaw({ type: "switch", sessionId });
  },
});

/** Conversation visée par un clic de notification (`?session=<id>`). */
const deepLinkSession = new URLSearchParams(window.location.search).get("session");

/**
 * LOT 36 (L4) — BOT de cette conversation, lu dans l'URL (`?b=<slug>`, même
 * convention que `/bots`). `null` ⇒ aucun bot demandé : toutes les trames de
 * connexion sont alors celles d'avant L4 (`botId` absent ⇒ bot du run).
 */
const botPage = botDeLaPage(window.location.search);
/**
 * LOT 38 — bot de la CONNEXION en cours (annoncé par `welcome.bot`), ou `null`
 * tant qu'il n'est pas connu. Sert à attribuer les conversations — et donc
 * leurs non-lus — au bon avatar de la rangée (une connexion = un bot).
 */
let botConnecte = null;
let deepLinkHandled = false;

/* ─── LOT 41 — « RÉGLAGES DU BOT » PORTE LE BOT AFFICHÉ ────────────────────
 * Le bandeau a DEUX boutons de réglages : « Réglages généraux » (lien mort vers
 * `/config`, aucune logique) et « Réglages du bot », dont l'`href` dépend du bot
 * AFFICHÉ — sinon il ouvrait toujours les réglages de `yuki`.
 *
 * ⚠️ Source du bot affiché, dans cet ordre : `botConnecte` (`welcome.bot`, le
 * bot RÉELLEMENT connecté), puis `?b=` de la page. Le repli (`yuki`) et le
 * rejet d'un bot retiré de l'instance vivent dans `urlReglagesBot` (testé sans
 * navigateur). On réécrit l'`href` des DEUX liens (barre du haut + panneau
 * téléphone) : `textContent`/libellés intacts, aucun HTML réinjecté.
 */
const liensReglagesBot = [
  document.getElementById("reglages-bot"),
  document.getElementById("mnav-reglages-bot"),
].filter((lien) => lien !== null);

function majLienReglagesBot() {
  const url = urlReglagesBot(
    botConnecte ?? botPage,
    botSwitcher.etat().bots,
  );
  for (const lien of liensReglagesBot) lien.setAttribute("href", url);
}

// Tout de suite : `?b=` de la page (ou repli `yuki`), sans attendre le réseau.
majLienReglagesBot();

/* ─── E2 — STORES PAR CONVERSATION (transport multiplexé) ──────────────────
 * Le serveur diffuse, PAR ABONNEMENT, les trames de TOUTES les conversations
 * listées (pas seulement la focalisée). Chaque trame porte son `sessionId` :
 * on la route vers le store du fil concerné. Le DOM ne reflète QUE la
 * conversation FOCALISÉE (comportement inchangé) — mais l'activité d'un fil
 * d'arrière-plan est VISIBLE dans la barre latérale, et on peut y basculer sans
 * rien perdre (le run continue côté serveur, l'historique arrive par snapshot).
 */
const storeBySession = new Map();
let lastSessions = [];
let lastBusyKey = "";

/* ─── Indicateur « message NON LU » (barre latérale) ───────────────────────
 * Deux informations DISTINCTES cohabitent dans la liste :
 *   - « en cours » (`.conv--busy`) : une tâche travaille MAINTENANT ;
 *   - « non lu » (`.conv--unread`) : un tour assistant s'est TERMINÉ dans une
 *     conversation que l'on ne regardait pas.
 * Un « non lu » s'allume sur la FIN D'UN TOUR (`run_finished`), jamais sur un
 * delta (sinon il s'allumerait en permanence pendant le flux). Il s'éteint
 * dès que la conversation devient la conversation FOCALISÉE (ouvrir = lire).
 * L'état est PERSISTÉ en `localStorage` : il survit à un rechargement / à un
 * redémarrage de la PWA, comme le repli de la barre.
 */

/** État persisté : `{ <sessionId>: <compteur> }`, purgé de tout non-exploitable. */
function loadUnread() {
  try {
    return parseUnread(window.localStorage.getItem(UNREAD_STORAGE_KEY));
  } catch {
    return {}; // Stockage indisponible (mode privé) : état en mémoire seulement.
  }
}

/** Persiste l'état non lu (best-effort, jamais bloquant). */
function persistUnread(counts) {
  try {
    window.localStorage.setItem(UNREAD_STORAGE_KEY, serializeUnread(counts));
  } catch {
    // Stockage indisponible : l'état reste en mémoire pour la session.
  }
}

let unreadBySession = loadUnread();
// LOT 38 — les badges de non-lus de la rangée lisent le MÊME état local : on le
// donne tout de suite, pour que les compteurs déjà enregistrés s'affichent dès
// le premier rendu (sans attendre une trame `sessions`).
botSwitcher.majNonLus(unreadBySession);

/** Remplace l'état non lu, le persiste et rafraîchit la barre. */
function commitUnread(next, refresh = true) {
  if (next === unreadBySession) return;
  unreadBySession = next;
  persistUnread(next);
  if (refresh) sessionsPanel.setUnread(next);
  // LOT 38 — le badge de la rangée d'avatars suit IMMÉDIATEMENT : ouvrir une
  // conversation éteint son compteur, donc le badge du bot disparaît sans mentir.
  botSwitcher.majNonLus(next);
}

/** Allume/compte un non-lu sur un fil NON focalisé (la conversation regardée ne s'allume jamais). */
function markConversationUnread(id) {
  if (!id || id === sessionId) return;
  commitUnread(addUnread(unreadBySession, id));
}

/** Éteint le non-lu d'une conversation (ouvrir = lire, sans exiger d'aller en bas). */
function markConversationRead(id) {
  if (!id) return;
  commitUnread(clearUnread(unreadBySession, id));
}

/** Store d'une conversation (créé à la demande). */
function storeOf(id) {
  if (!id) return null;
  let store = storeBySession.get(id);
  if (!store) {
    store = {
      id,
      state: "idle",
      activeRunId: null,
      lastSeq: 0,
      runningJobs: new Set(),
    };
    storeBySession.set(id, store);
  }
  return store;
}

/** `true` si la conversation TRAVAILLE (run en cours, tâche de fond active ou
 * résultat en attente de livraison). */
function isBusy(store) {
  return (
    Boolean(store) &&
    (store.state === "streaming" ||
      store.state === "waiting" ||
      store.runningJobs.size > 0)
  );
}

/** Reflète l'ensemble des conversations « en cours » dans la barre latérale. */
function refreshSidebarBusy() {
  const busy = busyIdList();
  const key = busy.join(",");
  if (key === lastBusyKey) return;
  lastBusyKey = key;
  sessionsPanel.setBusy(busy);
}

/** Identifiants des conversations EN COURS (triés, stable pour la comparaison). */
function busyIdList() {
  const busy = [];
  for (const store of storeBySession.values()) {
    // La conversation FOCALISÉE garde ses indicateurs habituels (attente, activité
    // de fond) : le point « en cours » de la barre ne sert qu'aux AUTRES fils,
    // pour que la conversation affichée se comporte EXACTEMENT comme avant.
    if (store.id === sessionId) continue;
    if (isBusy(store)) busy.push(store.id);
  }
  return busy.sort();
}

/** Applique un événement de session à l'ÉTAT (hors DOM) de son fil. */
function updateStoreState(store, frame) {
  switch (frame.type) {
    case "state":
      store.state = typeof frame.state === "string" ? frame.state : "idle";
      store.activeRunId = typeof frame.activeRunId === "string" ? frame.activeRunId : null;
      return;
    case "run_started":
      store.state = "streaming";
      return;
    case "run_finished":
      store.state = "idle";
      store.activeRunId = null;
      return;
    case "job_started":
      if (frame.jobId !== undefined && frame.jobId !== null) {
        store.runningJobs.add(String(frame.jobId));
      }
      return;
    case "job_finished":
      if (frame.jobId !== undefined && frame.jobId !== null) {
        store.runningJobs.delete(String(frame.jobId));
      }
      return;
    default:
      return;
  }
}

/**
 * Événement d'un fil NON focalisé : on nourrit SON store (aucun `seq` global,
 * aucun `resume` demandé — le rejeu ne concerne que la session focalisée).
 * Le DOM de la conversation affichée n'est JAMAIS touché ⇒ aucun mélange.
 */
function applyBackgroundEvent(id, frame) {
  const store = storeOf(id);
  if (!store) return;
  if (typeof frame.seq === "number" && frame.seq > 0) {
    if (frame.seq <= store.lastSeq) return; // doublon / REJEU de CE fil
  }
  // Décision AVANT d'avancer `lastSeq` : la garde anti-rejeu de
  // `shouldMarkUnread` compare le `seq` de la trame à celui DÉJÀ appliqué.
  const unread = shouldMarkUnread(store, frame);
  if (typeof frame.seq === "number" && frame.seq > 0) store.lastSeq = frame.seq;
  updateStoreState(store, frame);
  refreshSidebarBusy();
  // Un tour assistant TERMINÉ dans un fil non focalisé = un message non lu.
  if (unread) markConversationUnread(id);
}

/** Titre lisible d'une conversation (repli honnête), pour étiqueter une demande. */
function conversationLabelFor(id) {
  if (!id) return "";
  const info = lastSessions.find((entry) => entry.id === id);
  return info ? conversationTitle(info) : "";
}

/* ─── Attente & activité de fond ─────────────────────────────────────────
 * `#thinking` (`.thinking-indicator`) est l'UNIQUE indicateur d'attente : il
 * s'affiche dès qu'un run est lancé (`run_started`) et disparaît dès le premier
 * contenu. Le canal `thinking` du modèle est mort (modèle léger sans
 * raisonnement) — l'indicateur est donc piloté par l'ÉTAT DU RUN, jamais par
 * un canal qui n'arrive pas.
 *
 * `#job-activity` rend visible le cycle de vie des jobs d'arrière-plan (trames
 * `job_*`) : sans lui, une délégation de fond est INVISIBLE jusqu'au tour de
 * rapport. Il vit HORS de la conversation (jamais dans le transcript).
 */
els.thinking.textContent = THINKING_LABEL;

/** État des jobs d'arrière-plan connus, par `jobId`. */
const jobs = new Map();
let jobsTick = null;
let jobsHideTimer = null;
const jobActivityText = document.createElement("span");
jobActivityText.className = "job-activity__text";
const jobActivityTimer = document.createElement("span");
jobActivityTimer.className = "job-activity__timer";
// Le compteur change chaque seconde : il ne doit PAS être annoncé (anti-spam).
jobActivityTimer.setAttribute("aria-hidden", "true");
els.jobActivity.append(jobActivityText, jobActivityTimer);

function showThinking() {
  els.thinking.hidden = false;
}

function hideThinking() {
  els.thinking.hidden = true;
}

function renderJobActivity() {
  const view = describeActivity([...jobs.values()], Date.now());
  if (!view) {
    els.jobActivity.hidden = true;
    jobActivityText.textContent = "";
    jobActivityTimer.textContent = "";
    els.jobActivity.removeAttribute("data-tone");
    return;
  }
  jobActivityText.textContent = view.text;
  jobActivityTimer.textContent = view.timer;
  els.jobActivity.dataset.tone = view.tone;
  els.jobActivity.hidden = false;
}

/** Met à jour la cadence du compteur selon qu'une tâche est EN COURS. */
function syncJobsTick() {
  const hasRunning = [...jobs.values()].some((job) => job.status === "running");
  if (hasRunning && !jobsTick) {
    jobsTick = setInterval(renderJobActivity, JOB_TICK_MS);
  } else if (!hasRunning && jobsTick) {
    clearInterval(jobsTick);
    jobsTick = null;
  }
}

/** Efface l'activité de fond (bascule de fil : l'état appartient à un fil). */
function resetJobActivity() {
  jobs.clear();
  if (jobsTick) {
    clearInterval(jobsTick);
    jobsTick = null;
  }
  if (jobsHideTimer) {
    clearTimeout(jobsHideTimer);
    jobsHideTimer = null;
  }
  renderJobActivity();
}

/**
 * RÉINSTALLE l'activité de fond d'un fil depuis la liste AUTORITAIRE du serveur
 * (snapshot `jobs`, lue dans le `JobStore`).
 *
 * ⚠️ SOURCE DE VÉRITÉ = LE SERVEUR, jamais un état local : la liste ne contient
 * que les jobs ENCORE ouverts ⇒ un job terminé pendant que l'on regardait un
 * autre fil n'est PAS ressuscité (aucun faux « en cours »). Les étapes
 * intermédiaires manquées (`job_activity`) ne sont pas rejouables : elles sont
 * éphémères par construction.
 *
 * @param {Array<{ jobId?: string, task?: string, status?: string, startedAt?: string }>} entries
 */
function restoreJobActivity(entries) {
  // Le conteneur est PARTAGÉ entre conversations : on repart d'un état propre.
  resetJobActivity();
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.jobId === "string" && entry.jobId.length > 0 ? entry.jobId : "";
    if (!id) continue;
    // `queued` compte comme « en cours » : la tâche n'est PAS terminée. Un statut
    // terminal n'arrive jamais ici (filtré côté serveur).
    const startedAt = typeof entry.startedAt === "string" ? Date.parse(entry.startedAt) : NaN;
    jobs.set(id, {
      id,
      task: typeof entry.task === "string" ? entry.task : undefined,
      status: "running",
      // Repli honnête : sans date serveur, aucun compteur de durée n'est affiché
      // (`describeActivity` rend un compteur vide pour un instant non fini).
      startedAt: Number.isFinite(startedAt) ? startedAt : NaN,
    });
  }
  renderJobActivity();
  syncJobsTick();
}

function onJobStarted(frame) {
  const id = String(frame.jobId ?? "");
  if (!id) return;
  if (jobsHideTimer) {
    clearTimeout(jobsHideTimer);
    jobsHideTimer = null;
  }
  jobs.set(id, {
    id,
    task: typeof frame.task === "string" ? frame.task : undefined,
    status: "running",
    startedAt: Date.now(),
  });
  renderJobActivity();
  syncJobsTick();
}

function onJobFinished(frame) {
  const id = String(frame.jobId ?? "");
  if (!id) return;
  const existing = jobs.get(id);
  const startedAt = existing?.startedAt ?? Date.now();
  jobs.set(id, {
    id,
    task: existing?.task,
    status: typeof frame.status === "string" ? frame.status : "completed",
    startedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
  });
  renderJobActivity();
  syncJobsTick();
  // Un statut terminal reste visible un moment : il porte le résultat (statut +
  // durée). Il ne s'efface QUE s'il n'y a plus aucune tâche en cours.
  if (jobsHideTimer) clearTimeout(jobsHideTimer);
  jobsHideTimer = setTimeout(() => {
    jobsHideTimer = null;
    if ([...jobs.values()].some((job) => job.status === "running")) return;
    jobs.clear();
    renderJobActivity();
  }, JOB_FINISHED_HOLD_MS);
}

/* ─── Conversations multiples (barre latérale) ─────────────────────────────
 * Le panneau est un composant autonome monté par id. Chaque action envoie une
 * trame au gateway, qui reste la SOURCE DE VÉRITÉ (liste + conversation
 * active) : le client ne fait que refléter les trames `sessions` reçues.
 */
// Encart « agents » ancré en BAS de la barre latérale (sous la liste). Le
// on/off envoie `agent_enabled` : le SERVEUR décide du niveau (`disabled` ⇄
// précédent) et rediffuse la trame `agents` — un seul état, aucune divergence.
/** Dernier état des agents reçu (trame `agents`), par identifiant. */
let agentsById = new Map();

const sidebarAgents = initSidebarAgents({
  // Menu TÉLÉPHONE « Agents » : même état, même menu de niveau (appui long).
  extraTargets: [
    {
      list: document.getElementById("mnav-agent-list"),
      empty: document.getElementById("mnav-agent-empty"),
    },
  ],
  onToggle: (agentId, enabled) => {
    if (sendRaw({ type: "agent_enabled", agentId, enabled })) return;
    void HolafModal.alert(
      "Hors ligne",
      "Impossible de changer l'état de l'agent : la connexion au gateway est perdue.",
      { okText: "Compris" },
    );
  },
  // Menu contextuel de l'agent : choix du niveau de confirmation (D118).
  // ⚠️ MÊME état que le on/off : « Désactivé » = off ; un autre niveau = on.
  onSetLevel: (agentId, level) => {
    if (sendRaw({ type: "agent_level", agentId, level })) return;
    void HolafModal.alert(
      "Hors ligne",
      "Impossible de régler le niveau de l'agent : la connexion au gateway est perdue.",
      { okText: "Compris" },
    );
  },
  // DÉVERROUILLAGE d'un agent « matériel sensible » : action HUMAINE (saisie du
  // mot de passe d'instance). ⚠️ Le modèle ne peut pas la déclencher : il n'a
  // aucun outil pour ça, et le mot de passe ne quitte jamais navigateur → serveur.
  onUnlock: (agentId) => {
    const agent = agentsById.get(agentId);
    void (async () => {
      const result = await unlockAgentWithPassword({
        HolafModal,
        agentId,
        agentLabel: agent ? agentLabel(agent) : agentId,
      });
      if (result.cancelled) return;
      if (!result.ok) {
        await HolafModal.alert("Déverrouillage refusé", result.message, { okText: "Compris" });
        return;
      }
      await HolafModal.alert(
        "Agent déverrouillé",
        "L'agent est déverrouillé : il se reverrouillera tout seul après 15 min " +
          "sans activité (une commande réellement transmise remet le compte à zéro).",
        { okText: "Compris" },
      );
    })();
  },
});

/* ─── PLATEFORMES DE DISCUSSION (interrupteurs Mattermost / Discord) ───────
 * État AUTORITAIRE lu sur `GET /api/chat/status`. ⚠️ Les plateformes distantes
 * sont INDÉPENDANTES et le LOCAL n'en est pas une : il est toujours disponible.
 * La création d'une conversation locale reste décidée par le SERVEUR
 * (`creation.autorisee`) : ici on ne fait qu'empêcher un clic inutile — les trois
 * chemins de clic passent par `requestNew()`. */
let chatStatus = null;

/** Raison (serveur) pour laquelle on ne crée pas de conversation ; `null` si permis. */
function newConversationRefusal() {
  return creationRefusal(chatStatus);
}

/**
 * CHEMIN UNIQUE de création d'une conversation.
 * ⚠️ Un refus éventuel est décidé par le SERVEUR (`creation.autorisee`) : depuis
 * que le local n'est plus un mode qu'on quitte, il n'y a plus de refus — le
 * chemin, lui, reste unique.
 */
function requestNew() {
  const refusal = newConversationRefusal();
  if (refusal !== null) {
    void HolafModal.alert("Création désactivée", refusal, { okText: "Compris" });
    return false;
  }
  sendRaw({ type: "new" });
  return true;
}

/** Phrase d'aide par défaut de l'état vide (markup de `index.html`). */
const EMPTY_HINT_DEFAULT = "Sélectionnez une conversation ou créez-en une.";

/**
 * État des plateformes DU BOT AFFICHÉ (interrupteurs, jetons, connexion).
 *
 * ⚠️ DISTINCT de `chatStatus` (`GET /api/chat/status`), qui décrit le bot de la
 * PILE : c'est ce qui faisait dire « aucun jeton » à la barre latérale pour un bot
 * qui en avait un, avec un lien de remédiation vers `/bots?b=yuki`.
 */
let etatPlateformes = null;

/** Bot AFFICHÉ : celui de la connexion (`welcome.bot`), à défaut `?b=` de la page. */
function botAffiche() {
  return botConnecte ?? botPage;
}

/** Reflète l'état du mode dans le panneau, le bouton de l'état vide et la liste. */
function applyChatStatus(status) {
  chatStatus = status && typeof status === "object" ? status : null;
  sessionsPanel.setChatMode(chatStatus);
  const refusal = newConversationRefusal();
  if (els.emptyNew) {
    els.emptyNew.disabled = refusal !== null;
    els.emptyNew.title = refusal ?? "Nouvelle conversation";
  }
  // État vide : si le serveur refuse la création (ce n'est plus le cas en
  // pratique), « créez-en une » serait faux — on dit ce qui est vrai.
  if (els.emptyHint) {
    els.emptyHint.textContent =
      refusal !== null
        ? "Aucune conversation dans ce mode : la création est désactivée (voir la barre latérale)."
        : EMPTY_HINT_DEFAULT;
  }
}

/**
 * Relit l'état de la discussion (instance) PUIS celui des plateformes du bot affiché.
 *
 * ⚠️ Le second est indispensable : `GET /api/chat/status` ne parle QUE du bot de la
 * pile. Sans lui, la barre latérale affirme des faits qui ne portent pas sur le bot
 * qu'on regarde (défaut signalé par 3 captures).
 */
async function refreshChatStatus() {
  let status = null;
  try {
    status = await fetchChatStatus();
  } catch {
    // État illisible : on ne prétend RIEN (pas de badge « connecté » inventé).
    status = null;
  }
  applyChatStatus(status);
  try {
    etatPlateformes = await fetchEtatPlateformes(botAffiche(), { statutPile: status });
  } catch {
    // Lecture ratée : état INCONNU (jamais « aucun jeton »).
    etatPlateformes = null;
  }
  sessionsPanel.setEtatPlateformes(etatPlateformes);
  if (status !== null) {
    // La liste est AUTORITAIRE côté serveur : on la redemande (le serveur décide
    // de son contenu). Aucune trame n'est inventée ici.
    sendRaw({ type: "chat_refresh" });
  }
  return status;
}

/**
 * ⚠️ PLUS D'INTERRUPTEUR DE PLATEFORME DANS LA BARRE LATÉRALE (2026-11-13).
 *
 * Retour utilisateur : « pourquoi il y a des boutons on/off à cet endroit ? Je
 * crois pas l'avoir demandé. » Deux boutons qui ressemblaient à des onglets
 * n'étaient pas une navigation : ce sont des RÉGLAGES DE BOT, et ils se règlent
 * sur la page du bot (`/bots?b=<id>` → onglet « Plateformes »).
 * `savePlatformEnabled` (chat-mode.js) RESTE : c'est l'écriture de
 * `chat.<plateforme>.enabled` sur la route du bot, et elle est testée — seule
 * la barre latérale a cessé de la solliciter.
 */

/** Conversation à OUVRIR avant de déclencher « conversation dédiée » (menu). */
let pendingRecapId = null;
let recapSwitchTimer = null;
/** Délai (ms) au-delà duquel une bascule non confirmée est abandonnée. */
const RECAP_SWITCH_TIMEOUT_MS = 4000;

const sessionsPanel = initSessionsPanel({
  root: document.getElementById("sessions-sidebar"),
  HolafModal,
  footer: sidebarAgents.element,
  // Menu TÉLÉPHONE « Conversations » : MÊME rendu, mêmes indicateurs (non lu,
  // en cours, actif, épinglées), même menu du titre (appui long).
  extraLists: [
    {
      list: document.getElementById("mnav-conv-list"),
      empty: document.getElementById("mnav-conv-empty"),
    },
  ],
  onSwitch: (id) => {
    mobileNav.close();
    if (id !== sessionId) sendRaw({ type: "switch", sessionId: id });
  },
  onNew: () => {
    mobileNav.close();
    requestNew();
  },
  onRename: (id, title) => {
    mobileNav.close();
    sendRaw({ type: "rename", sessionId: id, title });
  },
  onSetAside: (id) => {
    mobileNav.close();
    sendRaw({ type: "setAside", sessionId: id });
  },
  // SUPPRESSION DÉFINITIVE (confirmation déjà donnée par le panneau, qui NOMME
  // la conversation). Le serveur efface le fil ; la mémoire n'est pas touchée.
  onDelete: (id) => {
    mobileNav.close();
    sendRaw({ type: "delete", sessionId: id });
  },
  // « Compacter… » : attente visible + compte rendu honnête (`session-actions.js`).
  onCompact: (id) => {
    mobileNav.close();
    if (sessionActions) sessionActions.request(id);
  },
  onPin: (id, pinned) => {
    sendRaw({ type: "pin", sessionId: id, pinned });
  },
  // Mode de RÉPONSE d'un CANAL (clic droit sur un canal distant) : déjà enregistré par
  // le panneau (`PATCH /api/chat/conversations/<id>`) ; on demande seulement la liste à
  // jour, qui est AUTORITAIRE côté serveur.
  onReplyMode: () => {
    sendRaw({ type: "chat_refresh" });
  },
  // ⚠️ BOT AFFICHÉ : joint aux réglages d'un canal distant pour que le serveur
  // écrive dans le miroir de CE bot (un canal = un bot).
  botId: () => botAffiche(),
  // Entrée « Conversation dédiée… » du MENU DU TITRE (téléphone ET bureau).
  // Le parcours n'est pas réécrit : on ouvre celui de `recap-dedicated.js`.
  // Sur une AUTRE conversation, on l'ouvre d'abord : le parcours repart quand
  // le serveur a confirmé la bascule (`pendingRecapId`, voir `sessions`).
  onRecapDedicated: (id) => {
    mobileNav.close();
    if (typeof id === "string" && id !== sessionId) {
      if (sendRaw({ type: "switch", sessionId: id })) {
        pendingRecapId = id;
        if (recapSwitchTimer) clearTimeout(recapSwitchTimer);
        // Filet de sécurité : si la bascule n'aboutit pas (conversation
        // disparue), on n'ouvre RIEN et on ne laisse pas d'état fantôme.
        recapSwitchTimer = setTimeout(() => {
          pendingRecapId = null;
          recapSwitchTimer = null;
        }, RECAP_SWITCH_TIMEOUT_MS);
        return;
      }
    }
    if (recapDedicated) recapDedicated.open();
  },
});

/* ─── Navigation TÉLÉPHONE (trois menus déroulants) ───────────────────────
 * Masquée en bureau par CSS : la barre latérale y reste entière. Sur téléphone,
 * elle remplace la barre latérale (absente) et donne accès à TOUT ce qu'elle
 * montrait : conversations (avec aperçu, non lus, en cours, actives, épinglées),
 * agents (connexion, niveau, dernière activité) et configuration.
 */
const mobileNav = initMobileNav({
  root: document.getElementById("mobile-nav"),
  layer: document.getElementById("mobile-nav-layer"),
  onNew: () => {
    requestNew();
  },
  getThemeSummary: () => {
    const select = document.getElementById("theme-family");
    const family = select?.selectedOptions?.[0]?.textContent?.trim() || "Neutre";
    const mode = String(getTheme()).endsWith("-light") ? "clair" : "sombre";
    return `${family} · ${mode}`;
  },
  // Bascule clair/sombre en CONSERVANT la famille (même moteur que la topbar).
  onToggleTheme: () => {
    const [family, mode] = String(getTheme()).split("-");
    setTheme(`${family}-${mode === "dark" ? "light" : "dark"}`);
  },
});

/* ─── Validation humaine — FENÊTRE FLOTTANTE (D118) ─────────────────────
 * La demande s'affiche AU-DESSUS de l'interface (position `fixed`), PARTOUT
 * (y compris sur `/config`), NON bloquante (aucun voile), DÉPLAÇABLE, et ne se
 * ferme PAS au clic à côté. Elle REMPLACE le bloc qui vivait dans le fil : une
 * seule fenêtre par demande, aucun double compte à rebours. État TEMPORAIRE de
 * l'interface (jamais un message, jamais dans l'historique : le serveur ne
 * l'envoie que par trames de contrôle). La décision part par le WebSocket
 * (trame `approval_decision`). */
const approvalLayer = createApprovalLayer({
  onDecide: (id, decision) => {
    if (sendRaw({ type: "approval_decision", id, decision })) return;
    approvalLayer.resetBusy();
    void HolafModal.alert(
      "Hors ligne",
      "Impossible d'envoyer votre décision : la connexion au gateway est perdue. " +
        "Réessayez une fois reconnecté.",
      { okText: "Compris" },
    );
  },
  // Demande de SECRET (`awaiting_secret`) : la valeur saisie part par le
  // WebSocket (trame `secret_submit`) puis est CHIFFRÉE côté serveur. ⚠️ Elle
  // n'est jamais renvoyée par l'API et n'est jamais journalisée.
  onSubmitSecret: (id, values) => {
    if (sendRaw({ type: "secret_submit", id, values })) return;
    approvalLayer.resetBusy();
    void HolafModal.alert(
      "Hors ligne",
      "Impossible d'envoyer le secret : la connexion au gateway est perdue. " +
        "Réessayez une fois reconnecté.",
      { okText: "Compris" },
    );
  },
});

/* ─── Capture d'écran DANS la conversation ────────────────────────────────
 * État TEMPORAIRE de l'interface (jamais un message, jamais dans l'historique) :
 * le serveur ne l'envoie QUE par trame de contrôle `screenshot`, jamais dans le
 * transcript ni le rejeu. L'image n'est affichée qu'ICI (à l'humain) : le modèle
 * ne la reçoit jamais. */
/* ─── VISIONNEUSE D'IMAGE (vignette cliquable + plein écran) ───────────────
 * ⚠️ UNE SEULE visionneuse, PARTAGÉE par les deux familles d'images du fil
 * (générées `/images/…` et captures `/captures/…`) : une image = une vignette
 * bornée (320 px bureau, 220 px téléphone) qui s'ouvre en PLEIN ÉCRAN au clic.
 *
 * ⚠️ C'est une SURCOUCHE FIXE posée sur `document.body` : elle ne touche NI au
 * fil, NI au `scrollTop`, NI à l'état STICKY (`conversationPinned`), NI au bouton
 * « revenir en bas » (PIÈGE ①). La navigation entre images se fait sur la LISTE
 * des vignettes présentes dans `#conversation`, dans l'ordre du DOM. */
const imageLightbox = createImageLightbox({ root: els.conversation });

const screenshotBlocks = createScreenshotBlocks({
  container: els.conversation,
  zoom: imageLightbox,
});

/* ─── IMAGES GÉNÉRÉES dans la conversation ─────────────────────────────────
 * CONSERVÉES (même réglage que les pièces jointes) : la carte revient après un
 * RECHARGEMENT, le serveur la ré-envoyant en trame de CONTRÔLE `image` juste après
 * le snapshot. La source est un chemin SAME-ORIGIN (`/images/<id>.<ext>`) :
 * aucune CSP à élargir. ⚠️ Contrairement aux captures d'agents, l'image a AUSSI
 * été transmise à Yuki, qui l'a donc vue et peut la juger.
 * ⚠️ La FICHE (prompt final) peut arriver APRÈS l'image : elle est alors insérée
 * SOUS l'image, jamais au-dessus (l'image ne bouge pas).
 * ⚠️ MÊME vignette cliquable et MÊME visionneuse que les captures d'écran. */
const imageBlocks = createImageBlocks({ container: els.conversation, zoom: imageLightbox });

/* ─── ACCUSÉS DE RÉCEPTION dans la conversation ────────────────────────────
 * Trame de CONTRÔLE éphémère `ack` (aucun `seq` consommé, jamais bufferisée,
 * JAMAIS prononcée) : une ligne courte au moment où une ACTION démarre
 * (délégation, génération d'image, commande).
 * ⚠️ Le TEXTE vient du MODÈLE (c'est le premier texte de son tour) ; le serveur
 * ne le remplace que si le modèle n'a rien écrit (`source: "fallback"`). Jamais
 * pour une question simple : c'est le SERVEUR qui décide, sur un test de forme
 * (une action longue a-t-elle été lancée ?), sans appel modèle supplémentaire. */
const ackBlocks = createAckBlocks({ container: els.conversation });

/* ─── PASTILLES D'APPELS D'OUTILS dans le fil ──────────────────────────────
 * Deux sources, UNE seule apparence (brique holaf `toolchip`) :
 *  - le DIRECT (trames de CONTRÔLE éphémères `tool_call` / `tool_result`, aucun
 *    `seq` consommé, jamais prononcées) ;
 *  - le RECHARGEMENT (`TranscriptEntry.tools`, relu dans la session) : les mêmes
 *    pastilles reviennent à la même place, avec le même regroupement ×N.
 * ⚠️ Repliées par défaut : les arguments et le résultat ne sont construits
 * qu'au PREMIER dépliage. */
const toolChips = createToolChips({ container: els.conversation });

/* ─── CARTE D'ERREUR TYPÉE dans le fil (brique holaf `chaterror`) ──────────
 * Un échec de tour n'est plus une phrase générique : il dit sa NATURE (silence
 * du modèle, coupure réseau, statut HTTP, abandon) et propose « Réessayer »
 * quand cela a un sens.
 *
 * ⚠️ UNE seule carte ACTIVE à la fois : une relance rejoue le DERNIER message
 * utilisateur côté serveur, jamais celui d'une carte plus ancienne. Les cartes
 * périmées restent lisibles mais leur bouton est neutralisé.
 * ⚠️ Le bouton n'est actif que TOUR AU REPOS et CONNECTÉ : pendant un run, un
 * message envoyé serait une INJECTION (steer) dans le tour en cours, pas une
 * relance ; hors ligne, il n'y aurait rien à envoyer. L'état est donc RÉÉVALUÉ
 * à chaque `refresh()` (voir `setSessionState` / `setConnection`). */
const errorCards = createErrorCards({
  container: els.conversation,
  canRetry: () => enLigne && etatSession !== "streaming",
  onRetry: () => relancerDernierTour(),
});

/* ─── FICHIERS dans la conversation (envoi ET réception) ───────────────────
 * Deux sources DISTINCTES :
 *  - les fichiers joints par l'UTILISATEUR portent leur marqueur DANS le
 *    message : leur carte est rendue avec la bulle et revient au rechargement ;
 *  - les fichiers envoyés par YUKI arrivent par trame de CONTRÔLE `file_sent`
 *    (éphémère, jamais bufferisée) : carte affichée immédiatement, retirée quand
 *    le fil est reconstruit (`reset`). */
const fileBlocks = createFileBlocks({
  container: els.conversation,
  zoom: imageLightbox,
  // ⚠️ Clic sur « Inclure dans la discussion » d'un fichier RÉCUPÉRÉ d'une
  // machine : il rejoint la liste des pièces jointes (même chemin que le
  // trombone). L'utilisateur peut ensuite envoyer son message avec le fichier.
  onInclude: (file) => {
    if (!file || typeof file.id !== "string") return;
    pendingFiles.set(file.id, file);
    rememberFile(file);
    refreshPendingFiles();
    if (els.input) els.input.focus();
  },
});

/* ─── E3 — Activité d'un SOUS-AGENT DANS le fil ────────────────────────────
 * Bloc COMPOSANT du fil (jamais un message) : replié par défaut, dépliable. Il
 * est alimenté par les trames de CONTRÔLE `job_activity` (éphémères, MUETTES) et
 * rattaché au fil `sessionId` de la conversation qui a lancé le sous-agent. */
const subagentActivity = createSubagentActivity({ container: els.conversation });

/* ─── Réflexion du modèle DANS le fil (canal `thinking`) ────────────────────
 * Alimenté par une trame de CONTRÔLE éphémère (aucun `seq` consommé) : un bloc
 * replié par défaut apparaît AVANT la réponse du tour, à sa place. Jamais dans
 * le transcript ni le rejeu ; jamais prononcé (voir thinking.js). */
const thinkingBlocks = createThinkingBlocks({ container: els.conversation });

/* ─── RÉACTIONS aux messages de Yuki ───────────────────────────────────────
 * Un message assistant porte un petit bouton en bas à droite (au survol sur
 * bureau, toujours visible au toucher) qui déploie UN menu à quatre sections
 * titrées : jugement technique / émotion / humeur / gratitude, chaque entrée avec
 * son libellé ET son explication.
 *
 * ⚠️ Une réaction N'EST PAS un message : le serveur la persiste À PART, la
 * rediffuse ici (trame de CONTRÔLE, état vivant) et l'injecte au modèle au tour
 * SUIVANT — aucun tour n'est déclenché, rien n'est prononcé, rien n'entre dans la
 * mémoire (sauf régularité, côté serveur). */
const reactionControl = createReactionControl({
  onChange: (entryId, reaction) => {
    if (!entryId || !sessionId) return;
    // `sessionId` est celui de la conversation AFFICHÉE : la réaction est
    // rattachée à la conversation ET au message (`entryId`), jamais au hasard.
    sendRaw({ type: "reaction", sessionId, entryId, reaction });
  },
});

/** Bascule l'état « aucune conversation ouverte » (le fil est masqué). */
function setEmptyState(empty) {
  if (els.chat) els.chat.classList.toggle("chat--empty", Boolean(empty));
}

/* ─── Voix / TTS (Lot 7, Lot C) ───────────────────────────────────────────
 * Articulation (voir docs/lot7.md §9.3) :
 *   - l'activation SERVEUR (`tts.enabled`) est décidée sur la page /config ;
 *   - le bouton de topbar = SOURDINE locale (localStorage), instantanée ;
 *   - l'affichage du bouton reflète l'état EFFECTIF (serveur ∧ non sourd) et
 *     ne ment donc jamais.
 */
const ttsPreference = createTtsPreference();
let ttsServerEnabled = false;
let ttsServerKnown = false;
let ttsStatusTimer = null;
/* Diagnostic « moteur absent » : requête TTS émise sans jamais de premier
 * octet PCM → on signale au lieu de prétendre que tout va bien. */
let ttsRequestedRun = null;
let ttsActivityRun = null;

const ttsPlayer = createTtsPlayer({
  onEvent: (event) => {
    // Alimente les étages serveur `playback_started` / `playback_aborted`.
    if (event.runId) {
      sendRaw({ type: "playback", runId: event.runId, event: event.type });
    }
  },
});

/** `true` si les trames reçues doivent être lues (serveur on + non sourd). */
function ttsAudible() {
  return ttsServerEnabled && !ttsPreference.muted;
}

function setTtsStatus(text, autoHideMs = 6000) {
  if (!els.ttsStatus) return;
  if (ttsStatusTimer) {
    clearTimeout(ttsStatusTimer);
    ttsStatusTimer = null;
  }
  els.ttsStatus.textContent = text ?? "";
  els.ttsStatus.hidden = !text;
  if (text && autoHideMs > 0) {
    ttsStatusTimer = setTimeout(() => {
      els.ttsStatus.hidden = true;
      els.ttsStatus.textContent = "";
    }, autoHideMs);
  }
}

/** Reflète l'état effectif de la voix dans le bouton de topbar. */
function refreshTtsToggle() {
  if (!els.ttsToggle) return;
  const state = resolveSpeechState({
    serverEnabled: ttsServerEnabled,
    muted: ttsPreference.muted,
  });
  // L'icône (haut-parleur / barré) est un SVG inline présent dans le markup :
  // les classes d'état ci-dessous décident lequel est visible (styles.css).
  els.ttsToggle.setAttribute("aria-pressed", String(state.pressed));
  els.ttsToggle.setAttribute("aria-label", state.label);
  els.ttsToggle.title = state.hint;
  els.ttsToggle.classList.toggle("tts-toggle--off", state.state === "off");
  els.ttsToggle.classList.toggle("tts-toggle--muted", state.state === "muted");
}

/** Lit l'état serveur (`tts.enabled`, `tts.volume`) — pas de mensonge sinon. */
async function loadTtsServerState() {
  try {
    const response = await fetch("/api/config", {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    const enabled = body?.fields?.["tts.enabled"]?.value;
    ttsServerEnabled = enabled === "on";
    ttsServerKnown = true;
    const volume = Number(body?.fields?.["tts.volume"]?.value);
    if (Number.isFinite(volume)) ttsPlayer.setVolume(volume);
  } catch {
    // Config illisible : état INCONNU → on n'affirme pas que la voix est active.
    ttsServerKnown = false;
    ttsServerEnabled = false;
  }
  refreshTtsToggle();
}

/** Geste utilisateur : débloque le contexte audio (autoplay) et bascule la sourdine. */
function onTtsToggleClick() {
  void ttsPlayer.unlock();
  if (!ttsServerEnabled) {
    setTtsStatus(
      ttsServerKnown
        ? "La voix est désactivée côté serveur : activez-la dans « Voix / TTS » (Configuration), puis redémarrez Yuki."
        : "État de la voix inconnu (configuration illisible).",
      9000,
    );
    return;
  }
  const muted = ttsPreference.toggle();
  if (muted) {
    // Coupe INSTANTANÉMENT la lecture en cours (sans aller-retour réseau).
    ttsPlayer.stopAll();
  }
  refreshTtsToggle();
  setTtsStatus(muted ? "Voix en sourdine sur ce navigateur." : "Voix active.");
}

function setConnection(online) {
  els.connection.textContent = online ? "connecté" : "hors ligne";
  els.connection.classList.toggle("pill--online", online);
  els.connection.classList.toggle("pill--offline", !online);
  // La relance exige une connexion : une carte d'erreur ouverte pendant une
  // coupure doit s'ouvrir (ou se refermer) dès que l'état change.
  enLigne = online === true;
  errorCards.refresh();
}

/**
 * ÉTAT de la conversation dans le bandeau : des mots LISIBLES, jamais le jargon
 * du serveur (`idle`, `streaming`). Au repos, la pastille est MASQUÉE : il n'y a
 * rien à dire, et une pastille « idle » ne veut rien dire pour l'utilisateur.
 */
function setSessionState(state) {
  if (state === "streaming") {
    els.sessionState.textContent = "en train de travailler";
    els.sessionState.hidden = false;
    els.stop.disabled = false;
  } else if (state === "waiting") {
    // E5 — travail en cours (lu dans le JobStore) : l'état « en attente » est
    // affiché quoi que dise le texte du modèle.
    els.sessionState.textContent = "en attente de vos décisions";
    els.sessionState.hidden = false;
    els.stop.disabled = true;
  } else if (state === "error") {
    els.sessionState.textContent = "erreur";
    els.sessionState.hidden = false;
    els.stop.disabled = true;
    hideThinking();
  } else {
    // Au repos : rien à signaler, aucune pastille (jamais le mot « idle »).
    els.sessionState.textContent = "";
    els.sessionState.hidden = true;
    els.stop.disabled = true;
    hideThinking();
  }
  // E5 — badge NON MASQUABLE : visible UNIQUEMENT sur l'état serveur `waiting`.
  if (els.pendingBadge) els.pendingBadge.hidden = state !== "waiting";
  // Une carte d'erreur rendue AVANT cette trame (elle arrive après
  // `run_finished`) doit s'ouvrir MAINTENANT, si le tour est bien terminé.
  etatSession = typeof state === "string" && state !== "" ? state : "idle";
  errorCards.refresh();
}

function clearEmpty() {
  const empty = els.conversation.querySelector(".empty");
  if (empty) empty.remove();
}

/* ─── Défilement ─────────────────────────────────────────────────────────
 * On ne colle en bas QUE si l'utilisateur y était DÉJÀ avant la mutation.
 * Sinon, remonter dans l'historique devient impossible : chaque delta le
 * ramènerait de force en bas. Le seuil tolère un léger décalage (arrondis).
 *
 * ⚠️ L'épinglage est un ÉTAT STICKY, réévalué UNIQUEMENT sur un `scroll` RÉEL.
 * La distance au fond NE SUFFIT PAS à décider : elle grandit aussi SANS que
 * l'utilisateur bouge, chaque fois que #conversation RÉTRÉCIT — la zone de
 * saisie grandit quand on tape un message LONG, et l'indicateur d'attente
 * s'affiche. Mesurer à ce moment-là déclarerait à tort le fil « non épinglé »
 * alors que personne n'a remonté (bug « le scroll auto se désactive quand
 * j'envoie un long message »). Un défilement de l'utilisateur, lui, émet un
 * `scroll` : c'est le SEUL signal fiable.
 */
const SCROLL_PIN_THRESHOLD_PX = 24;
/** Durée (ms) du maintien en bas après un clic « revenir en bas » (le contenu
 * qui streame grandit : on suit le fond, puis l'utilisateur reprend la main). */
const STICK_TO_BOTTOM_MS = 600;

/** Bouton « revenir en bas » (créé plus bas) ; référence pour rafraîchir sa
 * visibilité depuis `pinIfNeeded`, SEUL point de passage après chaque mutation. */
let scrollButton = null;
let recapDedicated = null;
/** Actions longues du menu du titre (« Compacter… ») — voir `session-actions.js`. */
let sessionActions = null;
/** `true` tant qu'un retour en bas FLUIDE est en cours (voir `goToEnd`). */
let stickToBottom = false;
let stickToBottomTimer = null;

/** État d'épinglage STICKY (voir la règle en tête de section). */
let conversationPinned = true;

/** Distance (px) au fond du fil ; 0 = collé en bas. */
function distanceFromBottom() {
  const el = els.conversation;
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

function isConversationPinned() {
  return conversationPinned;
}

/** Ré-évalue l'épinglage depuis la distance RÉELLE — appelé sur les `scroll`
 * (geste utilisateur ou défilement programmatique), JAMAIS après une mutation. */
function refreshPinnedFromScroll() {
  // Retour en bas FLUIDE en cours : les positions intermédiaires de l'animation
  // sont loin du fond ; les mesurer dé-épinglerait à tort avant stabilisation.
  if (stickToBottom) return;
  conversationPinned = distanceFromBottom() <= SCROLL_PIN_THRESHOLD_PX;
}

/** `true` si le poste demande à réduire les animations (accessibilité). */
function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

/** Défile jusqu'au fond MÊME calcul que `pinIfNeeded`, mais FLUIDE si permis. */
function scrollConversationToEnd() {
  const el = els.conversation;
  if (typeof el.scrollTo === "function" && !prefersReducedMotion()) {
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  } else {
    el.scrollTop = el.scrollHeight;
  }
}

/**
 * Retour en bas d'un clic sur le bouton : fluide, puis le fil RESTE épinglé le
 * temps que la position se stabilise (le contenu en cours de flux grandit
 * encore). Réutilise le défilement existant (`scrollConversationToEnd`).
 */
function goToEnd() {
  conversationPinned = true;
  stickToBottom = true;
  scrollConversationToEnd();
  if (stickToBottomTimer) clearTimeout(stickToBottomTimer);
  stickToBottomTimer = setTimeout(() => {
    stickToBottom = false;
    stickToBottomTimer = null;
  }, STICK_TO_BOTTOM_MS);
}

/**
 * L'utilisateur VIENT D'AGIR : il envoie un message. On lui montre TOUJOURS le
 * fond et on RÉ-ÉPINGLE — SANS dépendre d'un seuil de distance. C'est la règle
 * « un envoi ⇒ on va en bas » : quelle que soit la longueur du message (et donc
 * la taille de la zone de saisie), il veut voir sa bulle ET la réponse.
 * Distinct du cas « un message arrive alors qu'il lit plus haut » (on ne bouge
 * PAS) : ici l'utilisateur est l'AUTEUR du geste.
 */
function pinAfterUserSend() {
  conversationPinned = true;
  els.conversation.scrollTop = els.conversation.scrollHeight;
  if (scrollButton) scrollButton.refresh();
}

/** Geste utilisateur (molette, toucher, clavier) : il reprend la main. */
function cancelStickToBottom() {
  if (!stickToBottom) return;
  stickToBottom = false;
  if (stickToBottomTimer) {
    clearTimeout(stickToBottomTimer);
    stickToBottomTimer = null;
  }
}

function pinIfNeeded(pinned) {
  // Pendant un retour en bas, on SUIT le fond (le contenu grandit) au lieu de
  // mesurer un `pinned` devenu faux le temps de l'animation. Sinon, l'état
  // STICKY fait foi : il ne dépend pas de la croissance du contenu.
  if (stickToBottom) scrollConversationToEnd();
  else if (pinned || conversationPinned)
    els.conversation.scrollTop = els.conversation.scrollHeight;
  // Seul point de passage après mutation : la visibilité du bouton y est remise
  // à jour (masqué en bas, révélé dès qu'on remonte).
  if (scrollButton) scrollButton.refresh();
}

/* L'épinglage se réévalue sur chaque `scroll` RÉEL : un geste de l'utilisateur
 * (ou un défilement programmatique) qui éloigne du fond dé-épingle ; revenir au
 * fond ré-épingle. Enregistré AVANT le bouton pour que `isPinned()` voie l'état
 * à jour (le bouton, lui, rafraîchit sur `requestAnimationFrame`). */
els.conversation.addEventListener("scroll", refreshPinnedFromScroll, { passive: true });

/* ─── Bouton « revenir en bas » (uniquement si on a remonté le fil) ──────────
 * Flottant, discret, il n'apparaît qu'au-delà du seuil d'apparition et ramène en
 * bas (fluide + ré-épinglage) en RÉUTILISANT le défilement existant ci-dessus :
 * la visibilité relit `isConversationPinned`, l'état de retour `stickToBottom`,
 * et le clic appelle `goToEnd` — aucun second système de défilement.
 * ⚠️ Créé APRÈS `pinIfNeeded` : `refresh()` lit `stickToBottom` (état `let`). */
scrollButton = createScrollToBottom({
  conversation: els.conversation,
  isPinned: isConversationPinned,
  isReturning: () => stickToBottom,
  onActivate: goToEnd,
  onUserIntent: cancelStickToBottom,
});

/* ─── « Continuer dans une conversation dédiée » ────────────────────────
 * Depuis la conversation ouverte, l'utilisateur donne un SUJET ; le serveur
 * produit un RÉCAPITULATIF EXHAUSTIF (aperçu relisible/corrigeable) puis crée
 * une NOUVELLE conversation dédiée. Le fil d'origine n'est jamais modifié.
 * Le module ne fait QUE présenter et envoyer : toute la logique vit côté
 * serveur (un seul système de conversations, réutilisé).
 *
 * ⚠️ Plus de bouton dans le composeur : le déclencheur est l'entrée
 * « Conversation dédiée… » du MENU DU TITRE (téléphone ET bureau), câblée plus
 * haut via `onRecapDedicated` → `recapDedicated.open()`. */
recapDedicated = createRecapDedicated({
  send: sendRaw,
  getSessionId: () => sessionId,
  modal: HolafModal,
});

/* ─── « Compacter… » — COMPACTION FORCÉE ──────────────────────────────────
 * Le serveur lance D'ABORD une passe de mémoire sur la conversation entière,
 * PUIS compacte le fil (méthode de compaction du moteur, déclenchée a la
 * demande). L'attente est VISIBLE (même écran `HolafModal.busy` que le
 * récapitulatif) et le compte rendu vient du serveur : aucune invention ici. */
sessionActions = createSessionActions({ send: sendRaw, modal: HolafModal });

/* ─── Horodatage de l'interface ───────────────────────────────────────────
 * L'heure « juste HH:mm » est affichée PETITE et discrète sur la ligne de
 * métadonnées de chaque message ; la date complète n'apparaît QUE dans le
 * séparateur de jour. Rendu fidèle à la maquette validée (chat-layout) : trait
 * interrompu autour d'un libellé centré.
 *
 * ⚠️ FUSEAU (2026-11-04) : toutes les dates sont rendues dans le fuseau du
 * réglage `/config` `ui.timeZone` (défaut **UTC**), jamais celui du navigateur :
 * c'est lui qui faisait afficher une heure différente de Mattermost (UTC) pour
 * le même message. Le fuseau vient du SERVEUR (`welcome.timeZone`, puis trame de
 * contrôle `time_zone`) et s'applique à chaud (`reafficherHorodatages`).
 */

/** Instant exploitable (ms Unix positif), sinon `false`. */
function isTimestamp(ts) {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0;
}

/** Clé de jour dans le fuseau configuré, ou `null` si pas d'heure. */
function dayKeyOf(ts) {
  if (!isTimestamp(ts)) return null;
  return cleDeJour(new Date(ts));
}

/* Dernière clé de jour rendue (le séparateur ne se répète pas dans un même
 * jour). Réinitialisée à chaque rendu complet (`applyTranscript`). */
let lastDayKey = null;

/** Séparateur de jour : deux demi-traits (`::before`/`::after`) autour du libellé.
 * `before` permet de l'insérer AVANT un nœud existant (message utilisateur
 * inséré pendant une sortie en cours) au lieu de la fin du fil. */
function appendDaySeparator(label, before = null) {
  const separator = document.createElement("div");
  separator.className = "daysep";
  separator.setAttribute("role", "separator");
  separator.setAttribute("aria-label", label);
  const span = document.createElement("span");
  span.className = "daysep__label";
  span.textContent = label;
  separator.appendChild(span);
  if (before) els.conversation.insertBefore(separator, before);
  else els.conversation.appendChild(separator);
  return separator;
}

/** Insère un séparateur SI le jour change (le premier jour du fil est conservé). */
function ensureDaySeparator(ts, before = null) {
  const key = dayKeyOf(ts);
  if (key === null || key === lastDayKey) return;
  lastDayKey = key;
  appendDaySeparator(formatDayFr(new Date(ts)), before);
}

/**
 * RÉAFFICHE tous les horodatages du fil avec le fuseau COURANT, sans rechargement.
 *
 * ⚠️ Appelée quand le réglage `ui.timeZone` change (trame de contrôle
 * `time_zone`) : le SERVEUR date déjà les prompts dans le nouveau fuseau ; laisser
 * l'ancien à l'écran suffirait à récréer deux heures pour un même message.
 *
 * Les séparateurs de jour sont RECONSTRUITS (le jour d'un instant change avec le
 * fuseau) et les heures réécrites. Aucun autre état du fil n'est touché.
 */
function reafficherHorodatages() {
  const messages = [...els.conversation.querySelectorAll("[data-ts]")];
  if (messages.length === 0) return;
  for (const sep of [...els.conversation.querySelectorAll(".daysep")]) sep.remove();
  lastDayKey = null;
  for (const node of messages) {
    const ts = Number(node.dataset.ts);
    if (!isTimestamp(ts)) continue;
    ensureDaySeparator(ts, node);
    setMessageTime(node, ts, node.querySelector(".message__head--end") !== null);
  }
}

/**
 * Corps `.message__body` d'un message (texte brut). Le rendu markdown de
 * l'assistant possède son propre `.message__body.markdown` (voir `markdown.js`).
 * Le corps hérite du `white-space: pre-wrap` de la bulle (les sauts de ligne de
 * l'utilisateur sont conservés).
 */
function createMessageBody(text) {
  const body = document.createElement("div");
  body.className = "message__body";
  // ⚠️ Les fichiers joints portent leur MARQUEUR dans le texte du message : on
  // les détache ici pour afficher une CARTE cliquable à la place de la ligne
  // technique. Un message sans marqueur est rendu tel quel (aucun changement).
  const parsed = parseMessageFiles(text ?? "");
  body.textContent = parsed.text;
  if (parsed.files.length === 0) return body;
  const files = document.createElement("div");
  files.className = "message__files";
  for (const file of parsed.files) {
    // Vue COMPLÈTE si la page la connaît (envoi à l'instant), sinon le marqueur
    // suffit : le chemin et l'aperçu se déduisent du nom.
    files.appendChild(
      createFileCard(knownFiles.get(file.id) ?? file, {
        from: "user",
        // ⚠️ MÊME visionneuse que les images générées : une image jointe
        // s'agrandit au clic et se zoome comme les autres (`lightbox.js`).
        zoom: imageLightbox,
      }),
    );
  }
  body.appendChild(files);
  return body;
}

/**
 * Pose l'heure « juste HH:mm » EN TÊTE d'un message (`.message__head`, AU-DESSUS
 * du texte). `alignEnd` = bord extérieur à droite (messages utilisateur). Un
 * message SANS horodatage n'affiche rien (pas de ligne d'en-tête vide).
 *
 * ⚠️ L'instant est AUSSI posé en `data-ts` (MIETTE de mesure, invisible et muette) :
 * c'est lui qui permet aux médias restaurés APRÈS le snapshot (images générées,
 * captures) de retrouver leur place CHRONOLOGIQUE dans le fil au lieu de
 * s'empiler à la fin (voir `chronologicalAnchor`).
 */
function setMessageTime(element, ts, alignEnd) {
  if (!element || !isTimestamp(ts)) return;
  element.dataset.ts = String(ts);
  let head = element.querySelector(".message__head");
  if (!head) {
    head = document.createElement("div");
    head.className = "message__head";
    // Inséré AVANT le corps : l'heure est TOUJOURS au-dessus du texte.
    element.insertBefore(head, element.firstChild);
  }
  if (alignEnd) head.classList.add("message__head--end");
  let time = head.querySelector(".message__time");
  if (!time) {
    time = document.createElement("span");
    time.className = "message__time";
    head.appendChild(time);
  }
  time.textContent = formatHourFr(new Date(ts));
}

/**
 * Auteur d'un message (`.message__author`), pour les conversations MIROIR.
 *
 * ⚠️ Sans lui, un canal distant afficherait tous les humains comme « l'utilisateur »
 * et perdrait l'information la plus utile d'un canal d'équipe : QUI parle. Il est posé
 * dans le même en-tête que l'heure, AVANT elle.
 */
function setMessageAuthor(element, author) {
  if (!element || !author || typeof author !== "object") return;
  const nom = typeof author.nom === "string" ? author.nom.trim() : "";
  if (nom === "") return;
  let head = element.querySelector(".message__head");
  if (!head) {
    head = document.createElement("div");
    head.className = "message__head";
    element.insertBefore(head, element.firstChild);
  }
  let span = head.querySelector(".message__author");
  if (!span) {
    span = document.createElement("span");
    span.className = "message__author";
    // AVANT l'heure (le nom est l'information principale de la ligne).
    head.insertBefore(span, head.firstChild);
  }
  span.textContent = nom;
}

function appendMessage(role, text, pinned = isConversationPinned(), ts = null, before = null) {
  clearEmpty();
  ensureDaySeparator(ts, before);
  const div = document.createElement("div");
  div.className = `message message--${role}`;
  div.appendChild(createMessageBody(text));
  if (before) els.conversation.insertBefore(div, before);
  else els.conversation.appendChild(div);
  // L'heure est EN TÊTE pour TOUT message ; alignée au bord extérieur (droite)
  // pour l'utilisateur, à gauche pour l'assistant (y compris les bulles d'erreur).
  setMessageTime(div, ts, role === "user");
  pinIfNeeded(pinned);
  return div;
}

/**
 * Bulle assistant : le texte y est rendu en markdown (blocs stabilisés). Le
 * balisage est construit PROGRAMMATIQUEMENT (voir `markdown.js`) — jamais par
 * `innerHTML`, donc aucune injection possible et aucun style en ligne (CSP).
 *
 * @param {string|null} [text] — texte initial (rejeu de snapshot) ; `null` en flux.
 * @param {boolean} [pinned]
 * @param {number|null} [ts] — instant du message (ms Unix) ; `null` si inconnu.
 */
function appendAssistantMessage(text = null, pinned = isConversationPinned(), ts = null) {
  clearEmpty();
  ensureDaySeparator(ts);
  const div = document.createElement("div");
  div.className = "message message--assistant";
  const renderer = createMarkdownRenderer();
  if (typeof text === "string" && text.length > 0) renderer.setText(text);
  div.appendChild(renderer.element);
  els.conversation.appendChild(div);
  setMessageTime(div, ts, false);
  currentRenderer = renderer;
  pinIfNeeded(pinned);
  return div;
}

/**
 * Garantit qu'une bulle de CONTENU existe pour le run courant — DISTINCTE de la
 * bulle d'accusé — et la renvoie.
 *
 * ⚠️ POURQUOI : l'accusé est un MESSAGE À PART ENTIÈRE (sa bulle, son heure). Le
 * texte de la réponse ne doit donc jamais s'écrire dedans : il ouvre SA bulle,
 * juste en dessous — après l'image que l'action a éventuellement produite.
 *
 * @param {boolean} [pinned] état STICKY mesuré AVANT l'ajout.
 */
function ensureContentBubble(pinned = isConversationPinned()) {
  if (currentAssistant && !ackBlocks.has(currentAssistant)) return currentAssistant;
  const previous = currentAssistant;
  currentAssistant = appendAssistantMessage(null, pinned, Date.now());
  // Le pied technique (posé dès `run_started`) suit la réponse.
  adoptLiveStats(previous, currentAssistant);
  return currentAssistant;
}

/**
 * Ouvre une BULLE D'ERREUR : une carte typée y est posée toute seule (la bulle
 * n'est donc jamais vide), avec son bouton de relance.
 *
 * ⚠️ REPLI : si la carte ne peut pas être construite (brique indisponible,
 * description impossible), on retombe EXACTEMENT sur l'affichage d'avant — une
 * bulle d'erreur en texte brut. Un échec de rendu ne doit jamais être un échec muet.
 *
 * @param {{code?: string, message?: string}} err échec à décrire
 * @param {{retry?: boolean}} [opts]
 * @returns {HTMLElement} la bulle créée
 */
function appendErrorBubble(err, { retry = true } = {}) {
  // `pinned` mesuré AVANT que le fil ne grandisse (état STICKY préservé).
  const pinned = isConversationPinned();
  clearEmpty();
  ensureDaySeparator(Date.now());
  const div = document.createElement("div");
  div.className = "message message--assistant message--error";
  els.conversation.appendChild(div);
  setMessageTime(div, Date.now(), false);
  const carte = errorCards.show(err, { parent: div, host: div, retry });
  if (carte === null) {
    // Repli texte : le message RÉEL, jamais une bulle vide.
    div.appendChild(createMessageBody(err && err.message ? err.message : "erreur"));
  }
  pinIfNeeded(pinned);
  return div;
}

/**
 * Bulle de RÉCAPITULATIF GÉNÉRÉ (point de départ d'une conversation dédiée).
 *
 * ⚠️ Ce n'est NI un message de l'utilisateur NI un message de Yuki : c'est une
 * DONNÉE générée, rendue dans un bloc distinct (`message--recap`) avec un
 * libellé explicite, le SUJET visé et la conversation d'origine. Le corps est
 * rendu en markdown comme une réponse (donc relisible), sans jamais être lu par
 * la synthèse vocale (c'est un message de rôle `user` côté modèle).
 */
function appendRecapBlock(entry, pinned = isConversationPinned(), ts = null) {
  clearEmpty();
  ensureDaySeparator(ts);
  const div = document.createElement("div");
  div.className = "message message--recap";
  const head = document.createElement("div");
  head.className = "message__head";
  const label = document.createElement("span");
  label.className = "recap-block__label";
  label.textContent = "Récapitulatif généré — point de départ";
  head.appendChild(label);
  div.appendChild(head);
  const metaParts = [];
  if (typeof entry.subject === "string" && entry.subject.length > 0) {
    metaParts.push(`Sujet : ${entry.subject}`);
  }
  if (typeof entry.origin === "string" && entry.origin.length > 0) {
    metaParts.push(`Depuis « ${entry.origin} »`);
  }
  if (metaParts.length > 0) {
    const meta = document.createElement("p");
    meta.className = "recap-block__meta";
    meta.textContent = metaParts.join(" · ");
    div.appendChild(meta);
  }
  const renderer = createMarkdownRenderer();
  renderer.element.classList.add("recap-block__body");
  if (typeof entry.text === "string" && entry.text.length > 0) {
    renderer.setText(entry.text);
  }
  div.appendChild(renderer.element);
  els.conversation.appendChild(div);
  setMessageTime(div, ts, false);
  pinIfNeeded(pinned);
  return div;
}

/**
 * Point d'insertion CHRONOLOGIQUE d'un MÉDIA (image générée, capture) dans le fil.
 *
 * ⚠️ PROBLÈME RÉSOLU : les médias conservés sont ré-émis par le serveur APRÈS le
 * snapshot (`restoreMedia`, `src/gateway/ws/server.ts`). Les ajouter en fin de fil
 * mettait TOUTES les images en bas et TOUS les messages en haut : la chronologie
 * était perdue. On les insère donc AVANT le premier élément daté PLUS RÉCENT
 * qu'eux (les messages portent leur instant en `data-ts`).
 *
 * ⚠️ Ce qui donne l'ordre ACCUSÉ → IMAGE → TEXTE : l'image est créée PENDANT
 * l'action, donc APRÈS l'horodatage du message d'accusé et AVANT celui de la
 * réponse finale. Un média postérieur à tout le fil (cas du flux en direct)
 * reste simplement ajouté à la fin.
 *
 * @param {string|number|undefined} at instant du média (ISO 8601 ou ms Unix).
 * @returns {Node|null} nœud devant lequel insérer, ou `null` pour la fin du fil.
 */
function chronologicalAnchor(at) {
  const value = typeof at === "number" ? at : Date.parse(String(at ?? ""));
  if (!Number.isFinite(value) || value <= 0) return null;
  for (const child of els.conversation.children) {
    const stamp = Number(child.dataset ? child.dataset.ts : undefined);
    if (!Number.isFinite(stamp) || stamp <= 0) continue;
    if (stamp > value) {
      // ⚠️ Un séparateur de JOUR juste avant ce message appartient au message :
      // le média (antérieur) se place AVANT lui, dans le jour qui le précède.
      let node = child;
      while (
        node.previousElementSibling &&
        node.previousElementSibling.classList.contains("daysep")
      ) {
        node = node.previousElementSibling;
      }
      return node;
    }
  }
  return null;
}

function applyTranscript(transcript) {
  const pinned = isConversationPinned();
  // Le fil est reconstruit : on purge les blocs ÉPHÉMÈRES (validation, captures,
  // réflexion, réactions). Le serveur les ré-affichera s'ils vivent encore.
  approvalLayer.reset();
  screenshotBlocks.reset();
  imageBlocks.reset();
  ackBlocks.reset();
  fileBlocks.reset();
  subagentActivity.reset();
  thinkingBlocks.reset();
  reactionControl.reset();
  // Toute statistique EN DIRECT devient obsolète : on arrête le minuteur et on
  // oublie l'alignement t0 (les valeurs FINALES reviennent par `run_summary`).
  stopLiveStats();
  runT0ByRun.clear();
  // Pastilles d'outils : leur état de groupe (fusion ×N) est vidé avec le DOM —
  // le snapshot les reconstruit depuis `entry.tools`.
  toolChips.reset();
  // Cartes d'erreur : le fil est reconstruit sans elles (un échec n'est pas un
  // message du transcript), donc plus aucune carte n'est active.
  errorCards.reset();
  els.conversation.innerHTML = "";
  currentRenderer = null;
  lastDayKey = null;
  if (!Array.isArray(transcript) || transcript.length === 0) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "Envoyez un message pour commencer.";
    els.conversation.appendChild(p);
    pinIfNeeded(pinned);
    return;
  }
  // ─── FILS (canaux distants, `threadRootId`) ──────────────────────────────
  // ⚠️ Un FIL se reconnaît à son PARENT (`threadRootId`), qui voyage dans le transcript
  // depuis le lot 1. Une réponse dont la racine n'est PAS dans le fil affiché est rendue
  // normalement (elle ne doit pas disparaître sous prétexte que son parent est hors
  // fenêtre).
  const racines = new Set(
    transcript
      .filter((entry) => entry && typeof entry.threadRootId !== "string")
      .map((entry) => entry.id)
      .filter((id) => typeof id === "string"),
  );
  const reponsesParRacine = new Map();
  for (const entry of transcript) {
    if (!entry || typeof entry.threadRootId !== "string") continue;
    if (!racines.has(entry.threadRootId)) continue;
    const liste = reponsesParRacine.get(entry.threadRootId) ?? [];
    liste.push(entry);
    reponsesParRacine.set(entry.threadRootId, liste);
  }

  /**
   * Réponses d'un FIL, REPLIÉES par défaut (comme Mattermost).
   *
   * ⚠️ Le compteur est le SEUL indice visible quand le fil est replié : c'est lui qui
   * dit qu'il se passe quelque chose sous un message racine. Le dépliage est un CLIC
   * (ou Entrée au clavier : le contrôle est un vrai bouton avec `aria-expanded`).
   */
  function appendThreadBlock(replies, pinned) {
    const wrap = document.createElement("div");
    wrap.className = "thread";
    const count = replies.length;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "thread__toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = `${count} réponse${count > 1 ? "s" : ""}`;
    const body = document.createElement("div");
    body.className = "thread__body";
    // REPLIÉ PAR DÉFAUT (demande explicite : « état replié par défaut, déplié au clic »).
    body.hidden = true;
    toggle.addEventListener("click", () => {
      const ouvert = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", ouvert ? "false" : "true");
      body.hidden = ouvert;
    });
    wrap.append(toggle, body);
    // ⚠️ Les fonctions de rendu existantes écrivent dans `els.conversation` : on
    // redirige TEMPORAIREMENT la cible vers le corps du fil (et on restaure, même en
    // cas d'erreur). Aucune fonction de rendu n'est dupliquée pour les fils.
    const cible = els.conversation;
    const jourCourant = lastDayKey;
    els.conversation = body;
    try {
      for (const reply of replies) renderTranscriptEntry(reply, pinned);
    } finally {
      els.conversation = cible;
      lastDayKey = jourCourant;
    }
    if (body.children.length === 0) return null;
    return wrap;
  }

  for (const entry of transcript) {
    if (typeof entry.threadRootId === "string" && racines.has(entry.threadRootId)) continue;
    renderTranscriptEntry(entry, pinned);
    const replies = reponsesParRacine.get(entry.id);
    if (replies && replies.length > 0) {
      const block = appendThreadBlock(replies, pinned);
      if (block) els.conversation.appendChild(block);
    }
  }
  currentRenderer = null;
  pinIfNeeded(pinned);
}

/**
 * Rend UNE entrée de transcript (bulle, récapitulatif, ou rien du tout).
 *
 * ⚠️ Extrait de `applyTranscript` pour que les réponses d'un FIL soient rendues
 * EXACTEMENT comme les autres messages (aucun second rendu à maintenir).
 */
function renderTranscriptEntry(entry, pinned) {
  {
    const ts = entry.timestamp;
    if (entry.role === "user") {
      // ⚠️ L'AUTEUR est posé pour les conversations MIROIR (un canal d'équipe compte
      // plusieurs humains) ; une session locale n'en porte pas et rien ne change.
      setMessageAuthor(appendMessage("user", entry.text ?? "", pinned, ts), entry.author);
    } else if (entry.role === "recap") {
      appendRecapBlock(entry, pinned, ts);
    } else {
      // Statistiques PERSISTÉES : elles rétablissent le pied technique après un
      // rechargement. Absentes (ancienne session) ⇒ aucun pied, aucune ligne.
      // ⚠️ JAMAIS DE BULLE VIDE : une entrée sans contenu ET sans accusé n'est
      // pas rendue du tout (aucune bulle fantôme après restauration).
      const ackText = typeof entry.ack === "string" ? entry.ack : null;
      const bodyText = (entry.text ?? "").trim();
      // APPELS D'OUTILS du tour : rendus AVANT la bulle de ce message (même place
      // qu'en direct). Une entrée qui ne porte QUE des pastilles (run coupé en
      // plein outil) n'ouvre AUCUNE bulle : les pastilles seules.
      const tools = Array.isArray(entry.tools) ? entry.tools : [];
      if (bodyText === "" && ackText === null && tools.length > 0) {
        toolChips.restore(tools, null);
        return;
      }
      if (bodyText === "" && ackText === null) return;
      const meta = runMetricsText(entry.metrics);
      // ⚠️ L'ACCUSÉ EST UN MESSAGE À PART ENTIÈRE (sa propre bulle, son heure, son
      // texte normal) : il ouvre donc la PREMIÈRE bulle, AVANT l'image que
      // l'action a produite et AVANT la réponse. Une ancienne session peut encore
      // réunir les deux dans une même entrée : les deux bulles sont alors créées
      // ici, dans le MÊME ordre qu'en direct (aucune régression de relecture).
      if (ackText !== null) {
        const ackBubble = appendAssistantMessage(null, pinned, ts);
        setMessageAuthor(ackBubble, entry.author);
        ackBlocks.show(ackBubble, ackText);
        // Bulle d'accusé SEUL : elle EST le message du tour, elle porte donc son
        // pied technique (exactement ce que le direct avait affiché). Aucune
        // action, elle : la corrélation n'est admise que pour une VRAIE réponse.
        if (bodyText === "") {
          if (meta) setMeta(ackBubble, meta);
          return;
        }
      }
      const div = appendAssistantMessage(entry.text ?? "", pinned, ts);
      if (tools.length > 0) toolChips.restore(tools, div);
      setMessageAuthor(div, entry.author);
      if (meta) setMeta(div, meta);
      // RÉACTION : le serveur la fournit (store à part) avec l'identifiant STABLE
      // du message. Elle réapparaît donc à la bonne place après un RECHARGEMENT,
      // et peut être changée ou retirée.
      reactionControl.attach(div, {
        entryId: typeof entry.id === "string" ? entry.id : null,
        reaction: typeof entry.reaction === "string" ? entry.reaction : null,
      });
      // ⚠️ L'accusé, lui, a DEJA eu SA bulle juste au-dessus : il n'est jamais
      // recopié dans le corps de la réponse (aucun doublon de la phrase).
    }
  }
}

/**
 * Pied de message assistant (`.message__footer` > `.message__stats`) : ligne
 * TECHNIQUE « TTFT … · total … · N tok », EN BAS À DROITE. Créé À LA DEMANDE.
 * Aucune région `aria-live` : la valeur peut changer en continu, elle ne doit
 * pas être annoncée à chaque rafraîchissement.
 */
function statsSpan(element) {
  let footer = element.querySelector(".message__footer");
  if (!footer) {
    footer = document.createElement("div");
    footer.className = "message__footer";
    element.appendChild(footer);
  }
  let stats = footer.querySelector(".message__stats");
  if (!stats) {
    stats = document.createElement("span");
    stats.className = "message__stats";
    footer.appendChild(stats);
  }
  return stats;
}

/**
 * Valeurs FINALES (trame `run_summary`) : SEULES elles font foi. Le pied reprend
 * son état normal — il redevient annonçable (accessibilité), un message sans
 * statistiques n'ayant de toute façon AUCUN pied.
 */
function setMeta(element, text) {
  if (!element || !text) return;
  const stats = statsSpan(element);
  stats.removeAttribute("aria-hidden");
  stats.textContent = text;
}

/**
 * Valeurs PROVISOIRES (pendant le run) : purement VISUELLES. Le texte change en
 * continu, on le retire donc de l'arbre d'accessibilité pendant qu'il évolue
 * (même garde que le compteur de tâche de fond, `jobActivityTimer`) : un lecteur
 * d'écran ne bégaie pas sur une valeur par seconde. Il sera réintégré à l'arrivée
 * des valeurs finales.
 */
function setLiveMeta(element, text) {
  if (!element || !text) return;
  const stats = statsSpan(element);
  stats.setAttribute("aria-hidden", "true");
  stats.textContent = text;
}

/** Retire le pied (aucune statistique ⇒ aucune ligne, même provisoire). */
function clearMeta(element) {
  const footer = element ? element.querySelector(".message__footer") : null;
  if (footer) footer.remove();
}

/* ─── Stats EN DIRECT (pied provisoire, remplacé par les valeurs finales) ──
 * Dès `run_started`, un pied est posé et rafraîchi : le temps écoulé avance,
 * le TTFT apparaît au premier token (MESURE serveur, trame `phase`). À la fin,
 * le `run_summary` REMPLACE ces valeurs provisoires par les valeurs FINALES
 * (celles qui sont persistées) — jamais l'inverse. Le pied est créé EN MÊME
 * TEMPS que la bulle : sa présence ne décale donc jamais le fil.
 */
const LIVE_STATS_TICK_MS = 200;
/** Alignement `t0` serveur → horloge client, par `runId` (trame `phase`). */
const runT0ByRun = new Map();
let liveStats = null;
let liveStatsTimer = null;

/**
 * Déplace le pied de statistiques et l'alignement `t0` vers la bulle qui porte
 * désormais la RÉPONSE.
 *
 * ⚠️ Le pied est posé dès `run_started` (donc sur la bulle d'attente ou d'accusé) :
 * il doit suivre la réponse quand celle-ci ouvre SA bulle, sinon les chiffres
 * techniques resteraient accrochés à la ligne de statut.
 */
function adoptLiveStats(from, to) {
  if (!liveStats || !from || !to || from === to) return;
  liveStats.element = to;
  const footer = from.querySelector(":scope > .message__footer");
  if (footer) to.appendChild(footer);
  renderLiveStats();
}

function renderLiveStats() {
  if (!liveStats) return;
  const text = liveRunMetricsText({
    elapsedMs: Date.now() - liveStats.clientT0,
    ttftMs: liveStats.ttftMs,
  });
  if (text) setLiveMeta(liveStats.element, text);
}

function startLiveStats(runId, element) {
  stopLiveStats();
  if (typeof runId !== "string" || !element) return;
  const aligned = runT0ByRun.get(runId);
  liveStats = {
    runId,
    element,
    // Repli HONNÊTE : sans trame d'instrumentation alignée, on compte depuis
    // l'instant où l'interface a vu le run démarrer (jamais de valeur inventée).
    clientT0: typeof aligned === "number" ? aligned : Date.now(),
    ttftMs: null,
  };
  renderLiveStats();
  liveStatsTimer = setInterval(renderLiveStats, LIVE_STATS_TICK_MS);
}

function stopLiveStats() {
  if (liveStatsTimer) {
    clearInterval(liveStatsTimer);
    liveStatsTimer = null;
  }
  liveStats = null;
}

function sendRaw(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload));
  return true;
}

/** Déclare la présence (onglet visible / fenêtre focalisée) au serveur. */
const sendPresence = initPresenceTracking(sendRaw);

function handleFrame(frame) {
  if (!frame || typeof frame !== "object") return;
  const type = frame.type;

  // « Conversation dédiée » : l'aperçu (`recap_ready`) et les erreurs corrélées
  // portent NOTRE `requestId`. On les traite en priorité pour ne pas les
  // confondre avec une réponse de modèle.
  if (recapDedicated && recapDedicated.handleFrame(frame)) return;
  // « Compacter… » : progression (`compact_progress`) et compte rendu
  // (`compact_done`) corrélés par `requestId` — traités AVANT tout le reste,
  // sinon une erreur de compaction deviendrait une bulle d'assistant.
  if (sessionActions && sessionActions.handleFrame(frame)) return;

  if (type === "welcome") {
    // ⚠️ FUSEAU des horodatages : le serveur est la SEULE autorité (réglage
    // `ui.timeZone`, défaut UTC). Absent (serveur ancien) ⇒ `UTC` par défaut du
    // module — jamais le fuseau du navigateur.
    if (typeof frame.timeZone === "string") setTimeZone(frame.timeZone);
    // LOT 38 — à qui parle cette connexion : c'est ce qui permet d'attribuer
    // les conversations (et leurs non-lus) au BON bot dans la rangée d'avatars.
    botConnecte = typeof frame.bot === "string" && frame.bot !== "" ? frame.bot : botPage;
    // LOT 41 — c'est LE bot de cette conversation : le bouton « Réglages du bot »
    // doit mener à SES réglages, pas à ceux de `yuki`.
    majLienReglagesBot();
    if (frame.sessionId) sessionId = frame.sessionId;
    // Un `welcome { resumed: true }` acquitte notre `resume` : le rejeu (ou le
    // snapshot) suit, on autorise une nouvelle demande si un trou apparaissait.
    if (frame.resumed) resumePending = false;
    // Reconnexion : on purge les fenêtres de validation AVANT que le serveur ne
    // ré-émette les demandes ENCORE en attente. Une demande décidée PENDANT la
    // coupure ne doit PAS rester affichée (état vivant, pas d'historique).
    approvalLayer.reset();
    screenshotBlocks.reset();
    imageBlocks.reset();
    // ⚠️ Les accusés ne sont PLUS des blocs éphémères : ils font partie du
    // message (persistés avec lui). On ne les efface donc pas ici — le snapshot
    // qui suit reconstruit le fil, accusés compris.
    fileBlocks.reset();
    subagentActivity.reset();
    thinkingBlocks.reset();
    toolChips.reset();
    errorCards.reset();
    // Présence : le serveur sait ainsi si CETTE fenêtre regarde la conversation
    // (décision anti-spam des notifications). Envoyée après `hello`, une fois la
    // session courante connue du serveur.
    sendPresence();
    // Mode de discussion : relu à CHAQUE connexion (il a pu changer pendant la
    // coupure, ou depuis un autre onglet / la page `/config`).
    void refreshChatStatus();
    return;
  }
  if (type === "time_zone") {
    // Changement À CHAUD du fuseau (`/config` → `ui.timeZone`) : on réaffiche.
    if (typeof frame.timeZone === "string") {
      setTimeZone(frame.timeZone);
      reafficherHorodatages();
    }
    return;
  }
  if (type === "pong" || type === "bye") return;
  if (type === "error") {
    // Les erreurs de GESTION des conversations (doublon refusé, conversation
    // introuvable) ne sont pas des réponses de modèle : on les montre dans une
    // modale explicite, jamais comme une bulle d'assistant.
    if (frame.code === "session_inconnue" || frame.code === "PI_SESSION_ERROR") {
      void HolafModal.alert(
        "Action impossible",
        frame.message || "Cette action a échoué ; le serveur n'a fourni aucun détail.",
        { okText: "Compris" },
      );
      return;
    }
    // Validation tardive (déjà décidée ou expirée) : message HONNÊTE, jamais un
    // succès trompeur. La fenêtre correspondante a été retirée par `approval_cleared`.
    if (frame.code === "approval_not_found" || frame.code === "approval_unavailable") {
      approvalLayer.resetBusy();
      void HolafModal.alert(
        "Validation impossible",
        frame.message || "Cette demande de validation n'existe plus.",
        { okText: "Compris" },
      );
      return;
    }
    // RELANCE REFUSÉE (serveur qui ne sait pas relancer, tour encore en cours,
    // aucun message utilisateur à rejouer) : la carte d'erreur a DÉJÀ quitté le
    // fil, donc le refus est dit explicitement — jamais un clic silencieux.
    if (frame.code === "retry_unavailable") {
      void HolafModal.alert(
        "Relance impossible",
        frame.message || "Le dernier message n'a pas pu être relancé.",
        { okText: "Compris" },
      );
      return;
    }
    // Autre échec (réseau, erreur serveur) : on réactive les boutons de la fenêtre.
    approvalLayer.resetBusy();
    appendErrorBubble({
      code: typeof frame.code === "string" ? frame.code : "",
      message: frame.message || "erreur",
    });
    return;
  }
  if (type === "sessions") {
    const activeId = typeof frame.activeId === "string" ? frame.activeId : null;
    lastSessions = Array.isArray(frame.sessions) ? frame.sessions : [];
    sessionId = activeId;
    // « NON LU » : on purge les conversations disparues (mises de côté), puis
    // OUVRIR la conversation focalisée éteint son indicateur (ouvrir = lire,
    // sans exiger de faire défiler jusqu'en bas). `refresh=false` : le `update`
    // ci-dessous rend la liste complète avec l'état à jour.
    commitUnread(
      clearUnread(
        pruneUnread(
          unreadBySession,
          lastSessions.map((entry) => entry.id),
        ),
        activeId,
      ),
      false,
    );
    // E2 : la liste porte l'ensemble des conversations SUIVIES ; on y joint
    // l'état « en cours » ET « non lu » de chacune (indicateurs de la barre).
    sessionsPanel.update(lastSessions, activeId, busyIdList(), unreadBySession);
    // LOT 38 — la rangée d'avatars doit badger CHAQUE bot : on lui dit à qui
    // appartiennent les conversations reçues et où en sont les non-lus.
    botSwitcher.majSessions(
      lastSessions.map((entree) => entree.id),
      unreadBySession,
      botConnecte ?? botPage ?? botSwitcher.etat().duRun,
    );
    setEmptyState(activeId === null);
    // Bascule demandée depuis « Conversation dédiée… » : le serveur vient de
    // confirmer que cette conversation est ouverte ⇒ le parcours peut partir.
    if (pendingRecapId !== null && pendingRecapId === activeId) {
      pendingRecapId = null;
      if (recapSwitchTimer) {
        clearTimeout(recapSwitchTimer);
        recapSwitchTimer = null;
      }
      if (recapDedicated) recapDedicated.open();
    }
    // Clic sur une notification : on adopte la conversation visée, une seule
    // fois, et seulement si elle existe (sinon on reste sur l'état courant).
    if (!deepLinkHandled && deepLinkSession) {
      deepLinkHandled = true;
      const known = lastSessions.some((entry) => entry.id === deepLinkSession);
      if (known && deepLinkSession !== activeId) {
        sendRaw({ type: "switch", sessionId: deepLinkSession });
      }
    }
    return;
  }
  // Encart agents : ÉTAT de contrôle (aucun `seq` consommé), envoyé à la
  // connexion puis rediffusé à chaque changement du registre (jamais bufferisé).
  if (type === "agents") {
    // Le dernier état connu par ID sert au DÉVERROUILLAGE (nom lisible de
    // l'agent dans la fenêtre de mot de passe).
    agentsById = new Map(
      (Array.isArray(frame.agents) ? frame.agents : [])
        .filter((agent) => agent && typeof agent.agentId === "string")
        .map((agent) => [agent.agentId, agent]),
    );
    // ⚠️ VISIBILITÉ (lot 40) : le filtre porte sur le bot de CETTE conversation
    // (`botActif` de la trame, = `botId` de la connexion ; à défaut `?b=`). Le
    // serveur filtre DÉJÀ — ceci est la défense supplémentaire côté interface.
    sidebarAgents.update(frame.agents, frame.botActif ?? botPage);
    return;
  }
  if (type === "snapshot") {
    applySnapshot(frame);
    return;
  }

  // Validation humaine : ÉTAT TEMPORAIRE, trame de CONTRÔLE (aucun `seq`
  // consommé). Traitée AVANT la logique de curseur `seq`, sinon elle serait
  // prise pour un doublon. Jamais rejouée, jamais conservée.
  if (type === "approval") {
    // E2 : la fenêtre est GLOBALE ; on précise de QUELLE conversation vient la
    // demande (plusieurs fils peuvent en avoir en attente).
    approvalLayer.show(frame.approval, {
      conversation: conversationLabelFor(
        frame.approval ? frame.approval.sessionId : undefined,
      ),
    });
    return;
  }
  if (type === "approval_cleared") {
    approvalLayer.clear(String(frame.id));
    return;
  }
  if (type === "approval_result") {
    approvalLayer.showResult(frame.result);
    return;
  }
  // Demande de SECRET : ÉTAT TEMPORAIRE, trame de CONTRÔLE (aucun `seq`
  // consommé), traitée AVANT le curseur `seq`. Jamais rejouée, jamais
  // conservée. ⚠️ Ne porte JAMAIS une valeur : seulement les NOMS à fournir.
  if (type === "secret_request") {
    approvalLayer.showSecret(frame.request, {
      conversation: conversationLabelFor(
        frame.request ? frame.request.sessionId : undefined,
      ),
    });
    return;
  }
  if (type === "secret_cleared") {
    approvalLayer.clearSecret(String(frame.id));
    return;
  }
  // Capture d'écran : ÉTAT TEMPORAIRE, trame de CONTRÔLE (aucun `seq` consommé).
  // Traitée AVANT la logique de curseur `seq`, sinon elle serait prise pour un
  // doublon. Jamais rejouée, jamais conservée, jamais envoyée au modèle.
  if (type === "screenshot") {
    // ⚠️ INSERTION CHRONOLOGIQUE : après un rechargement, la trame arrive APRÈS
    // le snapshot (fil déjà complet) — le bloc doit retrouver SA place, pas la fin.
    // ⚠️ PIÈGE ③ : une insertion AU MILIEU du fil ne doit pas lâcher le défilement —
    // `pinned` est mesuré AVANT l'ajout, comme pour tout contenu qui grandit le fil.
    const pinned = isConversationPinned();
    screenshotBlocks.show(frame.screenshot, {
      before: chronologicalAnchor(frame.screenshot?.capturedAt),
    });
    pinIfNeeded(pinned);
    return;
  }
  // IMAGE GÉNÉRÉE : ÉTAT TEMPORAIRE, trame de CONTRÔLE (aucun `seq` consommé),
  // traitée AVANT le curseur `seq` (sinon prise pour un doublon). Jamais rejouée,
  // jamais conservée : le chemin est same-origin, donc la CSP reste inchangée.
  if (type === "image") {
    // ⚠️ MÊME INSERTION CHRONOLOGIQUE que les captures : l'image générée se place
    // ENTRE la bulle d'accusé et la bulle de réponse, comme en direct.
    // ⚠️ PIÈGE ③ : `pinned` mesuré AVANT l'insertion (état STICKY et bouton
    // « revenir en bas » préservés, même si la carte apparaît au milieu du fil).
    const pinned = isConversationPinned();
    imageBlocks.show(frame.image, {
      before: chronologicalAnchor(frame.image?.createdAt),
    });
    pinIfNeeded(pinned);
    return;
  }
  // FICHE d'une image DÉJÀ affichée (prompt final publié par le workflow) : elle
  // arrive APRÈS l'image et se place SOUS elle, sans jamais la déplacer. Trame de
  // CONTRÔLE (aucun `seq` consommé), traitée AVANT le curseur `seq`.
  if (type === "image_final_prompt") {
    imageBlocks.setFinalPrompt(String(frame.id ?? ""), frame.finalPrompt);
    return;
  }
  // ACCUSÉ DE RÉCEPTION : trame de CONTRÔLE (aucun `seq` consommé), traitée AVANT
  // le curseur `seq` (sinon prise pour un doublon). ⚠️ C'est la PREMIÈRE LIGNE de
  // la réponse : elle s'affiche DANS la bulle assistant du run (au-dessus du
  // corps markdown où le texte s'ajoutera ensuite), jamais dans un bloc séparé.
  // Un fil non focalisé ne la dessine pas.
  if (type === "ack") {
    const ackTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (ackTarget && ackTarget !== sessionId) return;
    const pinned = isConversationPinned();
    if (!currentAssistant) {
      currentAssistant = appendAssistantMessage(null, pinned, Date.now());
    }
    ackBlocks.show(currentAssistant, frame.text, frame.source);
    pinIfNeeded(pinned);
    return;
  }
  // FICHIER envoyé par Yuki : trame de CONTRÔLE (aucun `seq` consommé). La carte
  // apparaît DANS le fil, cliquable et téléchargeable (même origine, donc aucune
  // CSP à élargir). ⚠️ Aucun contenu ne voyage : seulement des métadonnées.
  if (type === "file_sent") {
    rememberFile(frame.file);
    fileBlocks.show(frame.file, { from: frame.from === "user" ? "user" : "yuki" });
    return;
  }
  // FICHIER RÉCUPÉRÉ depuis une machine appairée : trame de CONTRÔLE (aucun
  // `seq` consommé). Le fichier est SUR LE DISQUE de Yuki — la carte le signale
  // et propose « Inclure dans la discussion ». ⚠️ `pinned` mesuré AVANT
  // l'insertion (état STICKY et `scrollTop` préservés, PIÈGE ③).
  if (type === "file_received") {
    const receivedTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (receivedTarget && receivedTarget !== sessionId) return;
    const pinned = isConversationPinned();
    rememberFile(frame.file);
    fileBlocks.show(frame.file, {
      from: "agent",
      ...(typeof frame.agentName === "string" ? { agentName: frame.agentName } : {}),
    });
    pinIfNeeded(pinned);
    return;
  }
  // RÉACTION posée sur un message : trame de CONTRÔLE (aucun `seq` consommé),
  // traitée AVANT le curseur `seq` (sinon prise pour un doublon). Elle se
  // rattache au message par son `entryId` — jamais par sa position à l'écran.
  // Un fil NON focalisé n'est pas redessiné : son état revient au snapshot quand
  // on y bascule (le serveur reste la source de vérité).
  if (type === "reaction") {
    const target = typeof frame.sessionId === "string" && frame.sessionId.length > 0
      ? frame.sessionId
      : sessionId;
    if (!target || target !== sessionId) return;
    reactionControl.apply(frame);
    return;
  }
  // PASTILLE D'OUTIL qui DÉMARRE : trame de CONTRÔLE (aucun `seq` consommé),
  // traitée AVANT le curseur `seq` (sinon prise pour un doublon). Un fil NON
  // focalisé ne la dessine pas : son état revient avec son snapshot (les appels
  // sont dans le transcript, `TranscriptEntry.tools`).
  // ⚠️ Elle ne crée AUCUNE bulle : c'est une ligne compacte insérée juste
  // au-dessus de la réponse du tour (`currentAssistant`), comme les blocs de
  // réflexion. Deux appels identiques consécutifs fusionnent (×N).
  if (type === "tool_call") {
    const toolTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (!toolTarget || toolTarget !== sessionId) return;
    const pinned = isConversationPinned();
    // ⚠️ ANCRAGE : les pastilles d'un tour se placent juste AVANT la bulle qui
    // portera sa réponse. Si cette bulle est déjà celle d'un ACCUSÉ (message à
    // part entière), la réponse ouvrira une NOUVELLE bulle plus bas : les
    // pastilles vont alors à la fin du fil, sinon elles passeraient AU-DESSUS de
    // l'accusé (ordre ACCUSÉ → pastilles → RÉPONSE).
    const toolAnchor =
      currentAssistant && !ackBlocks.has(currentAssistant) ? currentAssistant : null;
    toolChips.showCall(frame, toolAnchor);
    pinIfNeeded(pinned);
    return;
  }
  // RÉSULTAT d'un outil : trame de CONTRÔLE. Il complète la pastille DÉJÀ
  // affichée (détail dépliable) — jamais une seconde pastille.
  if (type === "tool_result") {
    const resultTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (!resultTarget || resultTarget !== sessionId) return;
    toolChips.showResult(frame);
    return;
  }
  // E3 — ACTIVITÉ d'un sous-agent : trame de CONTRÔLE (aucun `seq` consommé),
  // traitée AVANT le curseur `seq` (sinon prise pour un doublon). Éphémère :
  // jamais rejouée, jamais conservée. Un fil NON focalisé ne la DESSINE pas
  // (son activité reste suivie via son store) ⇒ aucun mélange de fils.
  if (type === "job_activity") {
    const activityTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (activityTarget && activityTarget !== sessionId) return;
    subagentActivity.apply(frame);
    return;
  }
  // RÉFLEXION du modèle : trame de CONTRÔLE (aucun `seq` consommé), routée comme
  // l'activité ⇒ JAMAIS bufferisée (ni rejeu, ni snapshot). ÉPHÉMÈRE et MUETTE
  // (le serveur ne l'envoie jamais au TTS). Un fil NON focalisé ne la dessine
  // pas. Le bloc est inséré AVANT la réponse du tour (ancrage sur le message
  // assistant en cours).
  if (type === "delta" && frame.channel === "thinking") {
    const thinkingTarget =
      typeof frame.sessionId === "string" && frame.sessionId.length > 0
        ? frame.sessionId
        : sessionId;
    if (!thinkingTarget || thinkingTarget !== sessionId) return;
    showThinking();
    thinkingBlocks.append(frame.runId, frame.text, currentAssistant);
    return;
  }

  // ⚠️ E2 — ROUTAGE PAR CONVERSATION ──────────────────────────────────────
  // Toute trame de session porte son `sessionId`. Le fil FOCALISÉ suit le
  // chemin historique (curseur `seq` STRICT + rendu DOM). Un fil NON focalisé
  // ne nourrit QUE son propre store : le DOM affiché n'est JAMAIS touché ⇒
  // aucun mélange de messages entre deux fils.
  const target =
    typeof frame.sessionId === "string" && frame.sessionId.length > 0
      ? frame.sessionId
      : sessionId;
  if (target && target !== sessionId) {
    applyBackgroundEvent(target, frame);
    return;
  }

  // Événements de la conversation FOCALISÉE : application stricte par `seq`.
  if (typeof frame.seq === "number" && frame.seq > 0) {
    if (frame.seq <= lastSeq) return; // doublon
    if (frame.seq !== lastSeq + 1) {
      requestResume();
      return;
    }
    lastSeq = frame.seq;
  }
  if (frame.sessionId) sessionId = frame.sessionId;
  // Le store du fil focalisé reflète aussi son état (indicateur de la barre).
  // On y avance `lastSeq` : si ce fil devient NON focalisé, ses trames déjà
  // vues seront reconnues comme doublons (et un rejeu ne comptera pas).
  const focusedStore = storeOf(sessionId);
  if (focusedStore) {
    updateStoreState(focusedStore, frame);
    if (typeof frame.seq === "number" && frame.seq > focusedStore.lastSeq) {
      focusedStore.lastSeq = frame.seq;
    }
    refreshSidebarBusy();
  }
  applyEvent(frame);
}

function applySnapshot(frame) {
  if (frame.sessionId) sessionId = frame.sessionId;
  lastSeq = typeof frame.seq === "number" ? frame.seq : 0;
  resumePending = false;
  currentAssistant = null;
  currentRenderer = null;
  // Jobs d'arrière-plan ENCORE ouverts, tels que le SERVEUR les connaît (il les lit
  // dans le `JobStore`). Absents d'un snapshot ⇒ aucun job ouvert : c'est la seule
  // information qui décide de l'activité affichée (aucun état local périmé).
  const snapshotJobs = Array.isArray(frame.jobs) ? frame.jobs : [];
  // Le store du fil focalisé adopte l'état AUTORITATIF du snapshot (le run d'un
  // fil d'arrière-plan continue, lui, côté serveur et reste dans SON store).
  const store = storeOf(sessionId);
  if (store) {
    store.state = typeof frame.state === "string" ? frame.state : "idle";
    store.activeRunId = typeof frame.activeRunId === "string" ? frame.activeRunId : null;
    store.lastSeq = lastSeq;
    // On REMPLACE l'ensemble (on n'accumule pas) : un job terminé pendant qu'on
    // était ailleurs disparaît donc aussi de l'indicateur « en cours ».
    store.runningJobs.clear();
    for (const job of snapshotJobs) {
      if (job && typeof job.jobId === "string" && job.jobId.length > 0) {
        store.runningJobs.add(job.jobId);
      }
    }
  }
  refreshSidebarBusy();
  // Ouvrir/afficher une conversation éteint son indicateur « non lu ».
  markConversationRead(sessionId);
  // Éphémères rattachés au fil : on repart propre, puis on RESTAURE depuis l'état
  // du serveur (voir `restoreThreadActivity`).
  applyTranscript(frame.transcript);
  setSessionState(frame.state || "idle");
  restoreThreadActivity(frame, snapshotJobs);
}

/**
 * RESTAURE DANS LE FIL les indicateurs d'ACTIVITÉ d'une conversation qu'on
 * vient de rouvrir (bascule, rechargement, reconnexion).
 *
 * ⚠️ Le BUG corrigé : ces indicateurs sont des états VIVANTS (trames de contrôle
 * éphémères : `run_started`/
 * `job_started`) et `applyTranscript` reconstruit le DOM SANS eux. En revenant
 * sur une conversation qui tournait, le fil paraissait donc INACTIF alors que le
 * run continuait côté serveur.
 *
 * ⚠️ La source de vérité est le SNAPSHOT (état du host + `JobStore`), jamais un
 * état local : un run terminé pendant qu'on regardait ailleurs ne laisse AUCUN
 * faux « en cours ».
 *
 * @param {object} frame trame `snapshot` (état autoritatif)
 * @param {Array<object>} snapshotJobs jobs ENCORE ouverts de ce fil
 */
function restoreThreadActivity(frame, snapshotJobs) {
  // 1) ATTENTE. L'indicateur « Yuki réfléchit… » s'affiche ENTRE le lancement d'un
  // run et son premier contenu — exactement l'état que le host expose
  // (`awaitingFirstToken`). Hors de ce cas il est ÉTEINT (aucun faux « en cours »).
  const streaming = frame.state === "streaming";
  const awaitingFirstToken =
    typeof frame.awaitingFirstToken === "boolean" ? frame.awaitingFirstToken : streaming;
  if (streaming && awaitingFirstToken) showThinking();
  else hideThinking();

  // 2) ACTIVITÉ DE FOND (indicateur de la barre du composeur) du fil rouvert.
  restoreJobActivity(snapshotJobs);

  // 3) BLOC D'ACTIVITÉ DU SOUS-AGENT DANS LE FIL : un bloc par job ENCORE ouvert.
  // Les étapes détaillées manquées pendant l'absence ne sont pas rejouables
  // (trames éphémères, jamais bufferisées) : le bloc repart de l'étape de
  // lancement, avec l'intitulé RÉEL fourni par le serveur.
  for (const job of snapshotJobs) {
    if (!job || typeof job.jobId !== "string" || job.jobId.length === 0) continue;
    subagentActivity.apply({
      jobId: job.jobId,
      stage: "job_started",
      ...(typeof job.task === "string" ? { task: job.task } : {}),
    });
  }
  // Les blocs ont grandi le fil APRÈS l'épinglage final : on ré-épingle si
  // l'utilisateur était en bas (état STICKY), sinon on ne bouge pas.
  if (snapshotJobs.length > 0) pinIfNeeded(conversationPinned);
}

function applyEvent(frame) {
  switch (frame.type) {
    case "accepted":
      els.queued.hidden = !frame.queued;
      return;
    case "state":
      setSessionState(frame.state);
      if (frame.state === "idle") els.queued.hidden = true;
      if (frame.state === "idle" || frame.state === "error") {
        currentAssistant = null;
        currentRenderer = null;
        // Filet de sécurité : le `run_summary` précède TOUJOURS l'état terminal
        // (il porte les valeurs FINALES et arrête déjà le minuteur). Si une trame
        // se perdait, ceci évite un minuteur orphelin qui tournerait sans fin.
        stopLiveStats();
      }
      return;
    case "run_started": {
      els.queued.hidden = true;
      // Dès le lancement du run — AVANT le premier token — l'attente est
      // visible : c'est le seul indicateur entre l'envoi et le premier contenu.
      showThinking();
      // `pinned` mesuré AVANT que la bulle ne grandisse (attente + pied).
      const pinned = isConversationPinned();
      currentAssistant = appendAssistantMessage(null, pinned, Date.now());
      // AUCUNE BULLE VIDE : l'attente muette occupe la bulle tant que rien n'est dit.
      ackBlocks.pending(currentAssistant);
      // Pied de stats VISIBLE dès le lancement, mis à jour en direct (temps
      // écoulé) puis complété au premier token (TTFT).
      startLiveStats(frame.runId, currentAssistant);
      pinIfNeeded(pinned);
      // Nouveau run : réinitialise le diagnostic TTS.
      ttsRequestedRun = frame.runId ?? null;
      ttsActivityRun = null;
      // Un prompt de report (`origin: "job_report"`) est SYNTHÉTIQUE : l'UI ne
      // doit jamais afficher de bulle utilisateur pour lui. Le serveur exclut
      // déjà ce prompt du transcript ; ici on ne crée que la bulle assistant.
      if (frame.origin === "job_report") {
        currentAssistant.dataset.origin = "job_report";
        if (frame.jobId) currentAssistant.dataset.jobId = frame.jobId;
      }
      return;
    }
    case "delta":
      if (frame.channel === "thinking") {
        showThinking();
        return;
      }
      {
        // Du CONTENU arrive : l'attente est finie, l'indicateur disparaît.
        hideThinking();
        // `pinned` est mesuré AVANT d'ajouter le moindre contenu : on ne colle
        // en bas que si l'utilisateur y était déjà.
        const pinned = isConversationPinned();
        // ⚠️ L'accusé est UN MESSAGE À PART ENTIÈRE : la première ligne de contenu
        // n'entre donc PAS dans sa bulle, elle en ouvre une NOUVELLE, juste en
        // dessous — c'est ce qui donne l'ordre ACCUSÉ → IMAGE → TEXTE.
        ensureContentBubble(pinned);
        // Sans accusé, le premier mot remplace l'indicateur d'attente.
        ackBlocks.settled(currentAssistant);
        if (currentRenderer) currentRenderer.push(frame.text ?? "");
        pinIfNeeded(pinned);
      }
      return;
    case "phase":
      // Instrumentation : chaque trame porte `sinceT0Ms` (relatif au `t0`
      // SERVEUR). On en déduit l'alignement horloge client ↔ serveur, puis on
      // lit le TTFT RÉEL au premier token — jamais une valeur inventée.
      if (
        typeof frame.runId === "string" &&
        typeof frame.sinceT0Ms === "number" &&
        Number.isFinite(frame.sinceT0Ms) &&
        !runT0ByRun.has(frame.runId)
      ) {
        runT0ByRun.set(frame.runId, Date.now() - frame.sinceT0Ms);
      }
      if (liveStats && liveStats.runId === frame.runId) {
        const aligned = runT0ByRun.get(frame.runId);
        if (typeof aligned === "number") liveStats.clientT0 = aligned;
        if (frame.stage === "first_token" && typeof frame.sinceT0Ms === "number") {
          liveStats.ttftMs = frame.sinceT0Ms;
        }
        renderLiveStats();
      }
      if (frame.stage === "first_token") hideThinking();
      if (typeof frame.stage === "string" && frame.stage.startsWith("tts_")) {
        onTtsPhase(frame);
      } else if (frame.stage === "sentence_segmented") {
        onTtsPhase(frame);
      }
      return;
    case "run_finished": {
      hideThinking();
      els.queued.hidden = true;
      // L'alignement `t0` de ce run n'a plus d'usage (le `run_summary` — qui
      // porte les valeurs FINALES — suit immédiatement).
      runT0ByRun.delete(frame.runId);
      const pinned = isConversationPinned();
      // Dernier bloc (souvent resté en texte brut) : on le rend maintenant que
      // le flux est terminé, avant toute décision d'affichage. Le flush change
      // la hauteur : `pinned` a été mesuré AVANT.
      if (currentRenderer) currentRenderer.flush();
      // Le contenu RÉELLEMENT reçu (canal `content`). Sert à ne pas accuser le
      // moteur TTS à tort : une réponse vide n'a rien à prononcer.
      const producedContent = currentRenderer
        ? currentRenderer.text().trim().length > 0
        : false;
      if (
        ttsAudible() &&
        typeof frame.runId === "string" &&
        frame.runId === ttsRequestedRun
      ) {
        // Aucune trame audio encore reçue. DEUX causes très différentes :
        //  - aucune réponse texte : rien n'a été envoyé au moteur (réponse vide
        //    ou entièrement muette) — le moteur n'est PAS en cause ;
        //  - du texte existait mais aucun son n'est (encore) revenu.
        // Le diagnostic est DIFFÉRÉ : la synthèse du dernier segment démarre au
        // `run_finished`, ses premières trames arrivent juste après. Conclure
        // immédiatement accuserait à tort un run pourtant sonore. On laisse une
        // courte fenêtre, puis on distingue les deux causes sans jamais
        // affirmer que le moteur est mort alors qu'il est prêt.
        const finishedRunId = frame.runId;
        setTimeout(() => {
          if (finishedRunId === ttsActivityRun) return; // du son est arrivé
          setTtsStatus(
            producedContent
              ? "Aucun son reçu pour cette réponse : le texte n'a pas été prononcé."
              : "Aucune réponse texte à lire : le modèle n'a produit aucun contenu à prononcer.",
            9000,
          );
        }, 600);
      }
      if (currentAssistant) {
        // ⚠️ Le run vient d'être PERSISTÉ par le SDK : le serveur donne l'identifiant
        // STABLE de l'entrée de session du message. C'est LUI qui rattachera la
        // réaction au bon message (aucun identifiant inventé côté navigateur).
        // Sans identifiant (réponse vide, échec), aucun bouton n'est proposé.
        // Posé AVANT le `pinIfNeeded` final : la ligne du bouton fait grandir la
        // bulle, le défilement doit en tenir compte (état STICKY préservé).
        // `hasText` doit porter sur le CONTENU seul : l'en-tête (heure) et le
        // pied (infos techniques) font partie de la bulle mais ne sont PAS des
        // réponses du modèle.
        const hasText = producedContent;
        // ⚠️ L'accusé est un MESSAGE À PART : quand un tour se termine sur lui (ou
        // en échec), l'identifiant de corrélation et la réaction vont à SA bulle,
        // qui est alors tout le message du tour.
        if (typeof frame.entryId === "string") {
          reactionControl.attach(currentAssistant, { entryId: frame.entryId, reaction: null });
        }
        // ⚠️ Une note technique (interruption, échec, réponse vide) se dit dans une
        // bulle de TEXTE, jamais dans la bulle d'accusé (elle n'a rien à y faire :
        // l'accusé est un message complet, pas un préambule). Un tour qui s'achève
        // NORMALEMENT sur son accusé n'a donc AUCUNE note à ajouter.
        const hasAck = ackBlocks.has(currentAssistant);
        // ⚠️ Un ÉCHEC n'est plus une phrase posée dans le corps : c'est la CARTE
        // d'erreur typée (`error-card.js`), qui dit la NATURE de l'échec et
        // propose de relancer. La bulle n'est donc pas vide pour autant — la
        // carte EST son contenu. Repli : la note texte d'avant, si la brique
        // n'a pas pu décrire l'erreur.
        const note =
          frame.reason === "error"
            ? frame.errorMessage || "Le modèle n'a pas répondu (aucun détail fourni)."
            : frame.reason === "abort" && !hasText
              ? "(interrompu)"
              : frame.reason === "done" && !hasText && !hasAck
                ? "(aucune réponse texte reçue)"
                : null;
        if (frame.reason === "error") {
          const bubble = ensureContentBubble(pinned);
          bubble.classList.add("message--error");
          const carte = errorCards.show(
            { code: "llm_error", message: frame.errorMessage ?? "" },
            { parent: bubble, host: bubble, retry: true },
          );
          if (carte === null && currentRenderer) currentRenderer.setText(note);
        } else if (note !== null) {
          ensureContentBubble(pinned);
          // On écrit dans le CORPS markdown (jamais `textContent` de la bulle :
          // cela effacerait l'en-tête d'heure et le pied technique).
          if (currentRenderer) currentRenderer.setText(note);
        }
        ackBlocks.settled(currentAssistant);
        pinIfNeeded(pinned);
      } else if (frame.reason === "error") {
        // Aucune bulle en cours (échec avant tout contenu) : la carte ouvre sa
        // bulle, exactement comme une réponse.
        appendErrorBubble(
          { code: "llm_error", message: frame.errorMessage ?? "" },
          { retry: true },
        );
      }
      currentAssistant = null;
      currentRenderer = null;
      return;
    }
    case "run_summary": {
      // Valeurs FINALES : elles REMPLACENT les provisoires (jamais l'inverse) et
      // ce sont les seules que le serveur persiste (`yuki.run_metrics`).
      const text = runMetricsText(frame);
      const live =
        liveStats && liveStats.runId === frame.runId ? liveStats : null;
      stopLiveStats();
      runT0ByRun.delete(frame.runId);
      const target = live ? live.element : els.conversation.lastElementChild;
      if (target && target.classList.contains("message--assistant")) {
        if (text) setMeta(target, text);
        else clearMeta(target); // aucune stat réelle ⇒ aucun pied (pas de ligne fantôme)
      }
      return;
    }
    case "job_started":
      onJobStarted(frame);
      // Le cycle de vie des jobs d'arrière-plan est DÉSORMAIS VISIBLE : sans
      // cela, une délégation de fond reste invisible jusqu'au tour de rapport.
      return;
    case "job_finished":
      onJobFinished(frame);
      return;
    case "job_report":
      // Le tour de rapport arrive par `run_started` (origin="job_report") :
      // l'activité de fond reste affichée jusqu'à son statut terminal.
      return;
    default:
      return;
  }
}

function requestResume() {
  if (resumePending) return;
  resumePending = true;
  if (!sendRaw({ type: "resume", sessionId, fromSeq: lastSeq })) {
    resumePending = false;
  }
}

/** Traite une trame binaire `YTA1` (audio) — décodage défensif puis lecture. */
function handleBinaryFrame(data) {
  const decoded = decodeTtsFrame(data);
  if (!decoded) {
    console.warn("[tts] trame binaire illisible ignorée");
    return;
  }
  // E2 — DÉFENSE EN PROFONDEUR : on ne lit QUE l'audio du fil FOCALISÉ. Le
  // serveur ne synthétise déjà que la session focalisée (garde `routeTtsEvent`)
  // et ne livre l'audio qu'aux clients ABONNÉS ; si une trame d'un fil de fond
  // arrivait malgré tout, elle est JETÉE (jamais de double voix).
  if (decoded.header.sessionId && decoded.header.sessionId !== sessionId) return;
  // Seules les trames AUDIO comptent comme « du son a été émis » : les trames de
  // contrôle (`tts_end`/`tts_cancel`) sont émises même sans contenu. Compter ces
  // dernières comme de l'activité masquerait un vrai « aucun son ».
  if (decoded.header.type === "tts_audio") {
    ttsActivityRun = decoded.header.runId ?? ttsActivityRun;
  }
  // Sourdine locale ou serveur off : la trame est jetée (pas de lecture).
  if (!ttsAudible()) return;
  ttsPlayer.handleFrame(decoded);
}

/** Suit les étages TTS pour détecter un moteur absent (requête sans octet). */
function onTtsPhase(frame) {
  if (typeof frame.runId !== "string") return;
  if (frame.stage === "tts_requested") ttsRequestedRun = frame.runId;
  else if (frame.stage === "tts_first_byte" || frame.stage === "tts_segment_done") {
    ttsActivityRun = frame.runId;
  }
}

/* ─── FICHIERS à joindre (bouton, glisser-déposer, COLLAGE, TÉLÉPHONE) ───────
 * Le fichier est DÉPOSÉ au serveur (`POST /api/files`, corps = octets bruts) dès
 * qu'il est choisi : la barre de progression n'existe pas, mais un refus (trop
 * gros, disque en échec) est dit IMMÉDIATEMENT et EXPLICITEMENT — jamais un
 * envoi silencieux de fichier manquant.
 *
 * ⚠️ Le corps est envoyé en FLUX par `fetch` (un `File`/`Blob` est accepté tel
 * quel) : l'interface ne charge jamais le fichier entier en mémoire.
 * ⚠️ Trois entrées MÈNENT au MÊME chemin (`addFiles`) : le trombone (qui ouvre
 * aussi le sélecteur système du téléphone), le glisser-déposer et le COLLAGE
 * (voir `onPaste` plus bas). Aucun second chemin d'envoi n'existe.
 * ⚠️ TÉLÉPHONE : le bouton ouvre le sélecteur système (appareil photo, galerie,
 * fichiers) et reste le moyen UNIVERSEL : ni le glisser-déposer ni le collage
 * d'image n'y sont garantis. */
const pendingFiles = new Map();
let uploadingCount = 0;
/**
 * Vues COMPLÈTES des fichiers connus de cette page (identifiant → vue du
 * serveur) : elles portent le genre, la lisibilité et la raison exacte, ce que
 * le simple MARQUEUR du message ne dit pas. Sert aux cartes de la bulle en
 * direct (après un rechargement, la carte se reconstruit à partir du marqueur).
 * Bornée : ce n'est qu'un cache d'affichage.
 */
const knownFiles = new Map();
const MAX_KNOWN_FILES = 50;

function rememberFile(file) {
  if (!file || typeof file.id !== "string") return;
  knownFiles.set(file.id, file);
  while (knownFiles.size > MAX_KNOWN_FILES) {
    const oldest = knownFiles.keys().next().value;
    if (oldest === undefined) break;
    knownFiles.delete(oldest);
  }
}

/** Taille lisible (même règle que les cartes, source unique `file-block.js`). */
function refreshPendingFiles() {
  if (!els.pendingFiles) return;
  els.pendingFiles.replaceChildren();
  for (const file of pendingFiles.values()) {
    const chip = document.createElement("div");
    chip.className = "pending-file";
    const label = document.createElement("span");
    label.className = "pending-file__name";
    label.textContent = file.name;
    const meta = document.createElement("span");
    meta.className = "pending-file__meta";
    // ⚠️ VÉRITÉ : « non lisible » veut dire « Yuki n'en extrait aucun texte ». Ce
    // n'est PAS la même chose qu'invisible : une IMAGE est transmise au modèle EN
    // TANT QU'IMAGE (elle est vue, aucun texte n'en est extrait). Lui coller
    // « non lisible » serait un mensonge à l'écran.
    const unreadableNote =
      file.readable === false
        ? file.kind === "image"
          ? " · vue par le modèle"
          : " · non lisible"
        : "";
    meta.textContent = `${formatBytes(file.bytes)}${unreadableNote}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pending-file__remove";
    remove.setAttribute("aria-label", `Retirer ${file.name}`);
    remove.title = "Retirer";
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      pendingFiles.delete(file.id);
      refreshPendingFiles();
    });
    chip.append(label, meta, remove);
    els.pendingFiles.appendChild(chip);
  }
  els.pendingFiles.hidden = pendingFiles.size === 0 && uploadingCount === 0;
  if (uploadingCount > 0) {
    const waiting = document.createElement("span");
    waiting.className = "pending-file pending-file--waiting";
    waiting.textContent = "Envoi du fichier…";
    els.pendingFiles.appendChild(waiting);
  }
}

/**
 * Dépose UN fichier au serveur. Renvoie la vue du fichier, ou `null` en échec
 * (l'échec est TOUJOURS annoncé à l'utilisateur).
 */
async function uploadFile(file) {
  const headers = {
    // ⚠️ Nom en en-tête (pourcent-encodé) : le corps reste les OCTETS bruts du
    // fichier (aucun formulaire multipart à analyser côté serveur).
    "x-yuki-filename": encodeURIComponent(file.name || "fichier"),
    "content-type": file.type || "application/octet-stream",
  };
  const current = sessionId;
  if (current) headers["x-yuki-session"] = current;
  let response;
  try {
    response = await fetch("/api/files", { method: "POST", headers, body: file });
  } catch {
    void HolafModal.alert(
      "Envoi impossible",
      `Le fichier « ${file.name} » n'a pas pu être envoyé : la connexion au gateway a échoué.`,
      { okText: "Compris" },
    );
    return null;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || !payload.file) {
    // ⚠️ Le message du serveur est REPRIS TEL QUEL : il dit la cause ET le
    // plafond (jamais un échec muet, jamais un chiffre inventé ici).
    const message =
      payload && typeof payload.message === "string"
        ? payload.message
        : `Le fichier « ${file.name} » n'a pas été accepté (statut ${response.status}).`;
    void HolafModal.alert("Fichier refusé", message, { okText: "Compris" });
    return null;
  }
  return payload.file;
}

/**
 * Dépose une liste de fichiers (sélecteur, glisser-déposer, collage).
 *
 * ⚠️ C'est le SEUL chemin d'envoi : le collage ne réimplémente rien, il remet
 * ses fichiers ici (mêmes refus explicites, même liste d'attente).
 */
async function addFiles(fileList) {
  if (!fileList || fileList.length === 0) return;
  uploadingCount += 1;
  refreshPendingFiles();
  try {
    for (const file of [...fileList]) {
      const stored = await uploadFile(file);
      if (stored) {
        pendingFiles.set(stored.id, stored);
        rememberFile(stored);
      }
    }
  } finally {
    uploadingCount = Math.max(0, uploadingCount - 1);
    refreshPendingFiles();
  }
}

/* ─── COLLAGE d'un fichier ou d'une IMAGE (ordinateur) ──────────────────────
 * Une capture d'écran copiée ou un fichier copié (Finder, explorateur,
 * « Copier l'image » d'un navigateur) est traité EXACTEMENT comme un
 * glisser-déposer : mêmes fichiers, même envoi, même liste d'attente.
 *
 * ⚠️ ORDRE CRITIQUE : on rend la main SANS rien faire quand le collage ne
 * contient aucun fichier, et seulement ensuite on empêche le comportement par
 * défaut. Inverser les deux casserait le collage de TEXTE et le collage
 * `text/html` d'un tableur (le champ ne recevrait plus rien).
 * ⚠️ TÉLÉPHONE : `paste` n'expose en général AUCUNE image (l'appui long ouvre
 * le menu système du champ, qui propose « Coller » du texte). Le collage est
 * donc un confort d'ORDINATEUR ; sur téléphone le trombone (appareil photo,
 * galerie) reste le moyen d'envoyer une image. */
function onPaste(event) {
  const files = filesFromClipboard(event.clipboardData, { now: Date.now() });
  if (files.length === 0) return;
  event.preventDefault();
  void addFiles(files);
}

function sendMessage() {
  const text = els.input.value.trim();
  // ⚠️ Un fichier SANS légende est un envoi légitime : on n'exige pas de texte.
  if (text.length === 0 && pendingFiles.size === 0) return;
  // Aucune conversation ouverte (état vide) : on n'envoie RIEN dans le vide.
  if (!sessionId) return;
  // Une dépose est en cours : on attend qu'elle finisse (sinon l'identifiant du
  // fichier n'existerait pas encore côté serveur).
  if (uploadingCount > 0) {
    void HolafModal.alert(
      "Envoi en cours",
      "Un fichier est encore en cours de dépôt : réessayez dans un instant.",
      { okText: "Compris" },
    );
    return;
  }
  const attached = [...pendingFiles.values()];
  // ⚠️ Le marqueur porte l'identifiant STABLE du fichier : la carte est rendue
  // avec la bulle et REVIENT au rechargement (le marqueur est dans le message).
  const composed = [text, ...attached.map((file) => formatFileMarker(file))]
    .filter((part) => part.length > 0)
    .join("\n\n");
  // Nouveau message = barge-in local : la voix en cours s'arrête net.
  ttsPlayer.stopAll();
  // Geste utilisateur : débloque l'AudioContext pour la lecture à venir.
  if (ttsAudible()) void ttsPlayer.unlock();
  const clientMsgId = `m${++clientMsgCounter}`;
  const sentAt = Date.now();
  clearEmpty();
  // ⚠️ MESSAGE ENVOYÉ PENDANT UNE SORTIE EN COURS (steer) : le message assistant
  // EN COURS garde SON bloc. On n'ouvre PAS un nouveau bloc (ni ne réinitialise
  // `currentAssistant`/`currentRenderer`) : le flux continue d'être rendu dans
  // l'unique bloc déjà affiché, ce qui garde le markdown cohérent (une fence de
  // code ouverte reste rendue comme du code) et évite qu'une ligne soit coupée
  // au milieu. La bulle utilisateur est insérée JUSTE AVANT ce bloc, à sa place
  // chronologique (le message a été envoyé avant la fin de la réponse).
  const streamingAssistant = currentAssistant;
  appendMessage("user", composed, undefined, sentAt, streamingAssistant);
  // L'utilisateur vient d'AGIR : on va en bas et on ré-épingle EXPLICITEMENT,
  // indépendamment du seuil (un message LONG fait grandir la zone de saisie et
  // gonfle la distance au fond sans que l'utilisateur ait remonté).
  pinAfterUserSend();
  if (!streamingAssistant) {
    currentAssistant = null;
    currentRenderer = null;
  }
  els.input.value = "";
  els.input.style.height = "auto";
  // Les fichiers joints sont maintenant DANS le message : la liste d'attente est
  // vidée (ils restent stockés et rattachés à la conversation côté serveur).
  pendingFiles.clear();
  refreshPendingFiles();
  // ⚠️ Plus de champ `tz` : le fuseau des horodatages est un RÉGLAGE serveur
  // (`ui.timeZone`, défaut UTC). Envoyer celui du navigateur datait les prompts
  // dans l'heure de la machine, donc différemment de Mattermost (UTC).
  if (
    !sendRaw({
      type: "message",
      clientMsgId,
      text,
      ...(attached.length > 0 ? { files: attached.map((file) => file.id) } : {}),
    })
  ) {
    appendErrorBubble({ code: "stream_network", message: "Non connecté au gateway." });
    return;
  }
  // Attente LOCALE dès l'envoi : elle couvre le court intervalle avant
  // `run_started` (le serveur peut mettre un instant à accepter le run).
  showThinking();
}

/**
 * RELANCE du dernier message utilisateur (bouton « Réessayer » de la carte
 * d'erreur).
 *
 * ⚠️ RÈGLE (identique à Blobby) : on RELANCE le message déjà présent, on n'en
 * crée pas un second. C'est le SERVEUR qui rejoue — il retrouve le dernier
 * message de la conversation, remet la session AVANT ce message puis le
 * renvoie : aucune bulle utilisateur n'est ajoutée ici, et l'historique relu
 * (snapshot, rechargement) n'en contient donc qu'UNE.
 *
 * ⚠️ POURQUOI PAS UN `message` ORDINAIRE : renvoyer une trame `message` créerait
 * une SECONDE entrée utilisateur côté serveur (visible après reconnexion) et,
 * pendant un tour, serait injecté comme consigne (steer) au lieu de relancer.
 * Le bouton ne s'ouvre donc que tour au repos, et la trame dédiée `retry` dit au
 * serveur de REJOUER, pas d'ajouter.
 *
 * La carte et sa bulle d'erreur quittent le fil AVANT la relance : le message
 * d'échec ne parle plus d'un tour qui repart. Un refus serveur est dit dans une
 * modale (`retry_unavailable`, voir `handleFrame`), jamais silencieusement.
 */
function relancerDernierTour() {
  if (!sessionId) return;
  // Sécurité : pendant un run, une relance serait une injection — le bouton est
  // déjà désactivé, cette garde ne sert qu'aux appels programmatiques.
  if (etatSession === "streaming") return;
  if (!sendRaw({ type: "retry" })) {
    void HolafModal.alert(
      "Relance impossible",
      "La connexion au gateway est perdue : la relance partira dès qu'elle sera rétablie.",
      { okText: "Compris" },
    );
    return;
  }
  const retiré = errorCards.removeCard();
  // La bulle d'erreur retirée était peut-être la bulle courante : on ne doit pas
  // y écrire la réponse qui arrive.
  if (retiré) {
    currentAssistant = null;
    currentRenderer = null;
  }
  // Attente LOCALE dès la relance : elle couvre l'intervalle avant `run_started`.
  showThinking();
}

function abort() {
  // Stop = arrêt IMMÉDIAT de la lecture locale + purge du buffer, cohérent
  // avec le barge-in serveur (l'abort purge aussi la file TTS côté serveur).
  ttsPlayer.stopAll();
  sendRaw({ type: "abort" });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(
    MAX_RECONNECT_DELAY_MS,
    500 * 2 ** reconnectAttempts,
  );
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${proto}//${location.host}/ws`);
  // L'audio arrive en trames BINAIRES : on les reçoit en `ArrayBuffer`.
  socket.binaryType = "arraybuffer";

  socket.addEventListener("open", () => {
    reconnectAttempts = 0;
    setConnection(true);
    if (sessionId && lastSeq > 0) {
      // Reconnexion : on redemande le rejeu STRICTEMENT depuis le dernier `seq`
      // appliqué (le serveur rejoue `seq > fromSeq`, ou renvoie un snapshot).
      resumePending = true;
      if (!sendRaw({ type: "resume", sessionId, fromSeq: lastSeq, ...champBot(botPage) })) {
        resumePending = false;
      }
    } else {
      // Première connexion : `hello` renvoie l'état autoritatif (snapshot).
      resumePending = false;
      sendRaw({
        type: "hello",
        clientVersion: CLIENT_VERSION,
        ...(sessionId ? { sessionId } : {}),
        ...champBot(botPage),
      });
    }
  });

  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      handleBinaryFrame(event.data); // trame binaire `YTA1` (audio)
      return;
    }
    let frame;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return;
    }
    handleFrame(frame);
  });

  socket.addEventListener("close", () => {
    setConnection(false);
    resumePending = false;
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  });
}

/* Téléphone : le texte d'invite du composeur est RACCOURCI (la consigne
 * clavier n'a pas de sens au doigt et débordait du champ sur 360 px). Le texte
 * du bureau est celui du markup, restauré tel quel hors du dessin téléphone. */
const DESKTOP_PLACEHOLDER = els.input.getAttribute("placeholder") ?? "";
const MOBILE_PLACEHOLDER = "Écrivez un message…";
const mobileMedia =
  typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_MEDIA_QUERY) : null;
function syncInputPlaceholder() {
  const mobile = Boolean(mobileMedia && mobileMedia.matches);
  els.input.setAttribute(
    "placeholder",
    mobile ? MOBILE_PLACEHOLDER : DESKTOP_PLACEHOLDER,
  );
}
syncInputPlaceholder();
if (mobileMedia && typeof mobileMedia.addEventListener === "function") {
  mobileMedia.addEventListener("change", syncInputPlaceholder);
}

/* Bouton STOP : CARRÉ à icône (36×36), sans libellé texte. L'icône `stop` de la
 * brique holaf-icons est un rectangle en trait ; le CSS la REMPLIT pour obtenir
 * le carré plein arrondi du dessin validé (aucun SVG écrit à la main). Le bouton
 * d'ENVOI reste séparé. */
const stopIcon = iconNode("stop", "icon icon--stop");
if (stopIcon) els.stop.replaceChildren(stopIcon);

/* Joindre un fichier : icône `paperclip` de la brique holaf-icons (aucun SVG
 * écrit à la main). Le bouton reste SÉPARÉ de l'envoi et de l'arrêt. */
const attachIcon = iconNode("paperclip", "icon");
if (attachIcon && els.attach) els.attach.replaceChildren(attachIcon);
if (els.attach && els.fileInput) {
  els.attach.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", () => {
    const files = els.fileInput.files;
    void addFiles(files);
    // On remet le sélecteur à zéro : réenvoyer DEUX FOIS le même fichier doit
    // fonctionner (sinon le second `change` ne se déclencherait jamais).
    els.fileInput.value = "";
  });
}

/* Glisser-déposer (ordinateur) : CONFORT seulement — le bouton ci-dessus reste
 * le moyen universel, y compris sur téléphone où le glisser-déposer n'existe
 * pas. On n'accepte QUE des fichiers (un texte glissé garde son usage normal). */
if (els.chat) {
  const hasFiles = (event) =>
    Boolean(
      event.dataTransfer &&
        Array.from(event.dataTransfer.types ?? []).includes("Files"),
    );
  els.chat.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    els.chat.classList.add("chat--dragover");
  });
  els.chat.addEventListener("dragleave", (event) => {
    if (event.target !== els.chat) return;
    els.chat.classList.remove("chat--dragover");
  });
  els.chat.addEventListener("drop", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    els.chat.classList.remove("chat--dragover");
    void addFiles(event.dataTransfer.files);
  });
}

els.input.addEventListener("paste", onPaste);
els.send.addEventListener("click", sendMessage);
els.stop.addEventListener("click", abort);
if (els.emptyNew) {
  els.emptyNew.addEventListener("click", () => {
    requestNew();
  });
}
if (els.ttsToggle) els.ttsToggle.addEventListener("click", onTtsToggleClick);
// Comportement clavier (uniformisé avec Blobby et Pi-Web, règle de référence :
// brique holaf `HolafChatComposer.resolveSubmitKey`) :
//   Entrée            → envoyer
//   Maj+Entrée        → retour à la ligne (défaut du textarea, non intercepté)
//   Ctrl/Méta+Entrée  → envoyer (commodité)
//   composition IME   → JAMAIS d'envoi (la touche valide la composition ;
//                       certains moteurs rapportent keyCode 229 sans
//                       `isComposing`, d'où les deux gardes)
els.input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  if (event.isComposing || event.keyCode === 229) return;
  if (event.shiftKey) return;
  event.preventDefault();
  sendMessage();
});
els.input.addEventListener("input", () => {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 180)}px`;
});

setConnection(false);
setSessionState("idle");
refreshTtsToggle();
void loadTtsServerState();
// Mode de discussion : état lu au démarrage (sélecteur + badge + création).
void refreshChatStatus();
connect();
