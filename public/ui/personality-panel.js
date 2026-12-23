/**
 * Panneau « Personnalité par défaut + Règles communes » de la page `/config`
 * (Réglages généraux).
 *
 * ⚠️ UNE SEULE PERSONNALITÉ (décision utilisateur du 2026-11-14) : la
 * personnalité d'un bot est la clé `prompts.personnalite` (onglet
 * « Personnalité » de `/bots?b=<slug>`). Le fichier `personality.md` édité ICI
 * n'est PLUS une seconde personnalité : c'est un simple **défaut d'amorçage**,
 * lu une fois pour un bot qui n'a AUCUNE personnalité enregistrée. Il n'est
 * jamais ajouté à la personnalité du bot.
 *
 * ⚠️ `rules.md` n'est PAS de la personnalité : ce sont des RÈGLES COMMUNES —
 * elles s'appliquent à TOUS les bots et PRIMENT sur la personnalité et sur les
 * consignes du bot. Le fichier garde son nom (`rules.md`), l'interface l'appelle
 * « Règles communes » (le nom le plus compréhensible pour un humain).
 *
 * Panneau d'INSTANCE (fichiers de l'installation), jamais monté sur la page d'un
 * bot ; l'avatar d'un bot se règle dans l'onglet « Général » de cette page-là.
 *
 * Composant autonome monté par id (comme `agents-panel.js`). Il permet de :
 *   - LIRE et ÉDITER la personnalité partagée de l'instance (textarea), avec la
 *     taille et une alerte quand on approche de la borne ;
 *   - ENREGISTRER (`PUT /api/self/personality`, en-tête X-Yuki-Config) ;
 *   - REVENIR À LA VERSION PRÉCÉDENTE (`POST /api/self/personality/revert`) ;
 *   - CONSULTER l'historique des versions (aperçus) ;
 *   - éditer les RÈGLES COMMUNES (`/api/self/rules`, éditées par l'utilisateur
 *     seul) et la mémoire durable (archive récupérable, versions).
 *
 * CSP stricte (`style-src 'self'`) : aucun `<style>` injecté, aucun `style=` —
 * tout le CSS vit dans `config.css`.
 *
 * ⚠️ Le fichier est SÉPARÉ du prompt système de sûreté et de la personnalité du
 * bot : relu à CHAQUE tour, donc une modification s'applique à chaud.
 */

const JSON_HEADERS = { accept: "application/json" };
/** Préfixe historique de l'API mémoire : celle du bot de la PILE (`/config`). */
const BASE_MEMOIRE_PILE = "/api/memory";
/** Suffixes des routes mémoire, ajoutés au préfixe (`base`) du bot visé. */
const ROUTE_RESET = "/reset";
const ROUTE_ENTRY = "/entry/";
const ROUTE_VERSIONS = "/versions/";
const ROUTE_DOWNLOAD = "/download";
const ROUTE_RESTORE = "/restore";
const WRITE_HEADERS = { "content-type": "application/json", "x-yuki-config": "1" };

/** Seuil d'alerte « proche de la borne » (90 % de la taille maximale). */
const NEAR_LIMIT_RATIO = 0.9;
/** Longueur maximale du textarea affiché (le serveur reste l'autorité). */
const TEXTAREA_MAXLENGTH = 20000;

function h(tag, props = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "onclick") el.addEventListener("click", value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false && value !== undefined && value !== null) {
      el.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children)) {
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function apiMessage(error, fallback) {
  const data = error?.data ?? {};
  return data.message ?? data.error ?? error?.message ?? fallback;
}

/** Nombre de POINTS DE CODE (`[...text].length`), comme le serveur. */
function codePointLength(text) {
  return [...String(text)].length;
}

const BOOTSTRAP_HELP = [
  "Ce texte est la PERSONNALITÉ PAR DÉFAUT de l'installation : il sert uniquement à AMORCER un bot " +
    "qui n'a AUCUNE personnalité enregistrée. La personnalité d'un bot se règle sur SA page " +
    "(onglet « Personnalité ») — c'est elle, et elle seule, qui est utilisée pour ce bot.",
  "Il n'y a donc qu'UNE personnalité : le champ « Personnalité » (ci-dessus, réglage d'instance, et " +
    "par bot). Ce fichier n'est qu'un secours pour un bot qui n'en a pas encore.",
  "Il n'est JAMAIS ajouté à la personnalité d'un bot : si le bot a une personnalité, ce texte est " +
    "ignoré (aucune concaténation, aucun doublon).",
  "Quand un bot n'a pas de personnalité enregistrée, ce texte est repris au DÉMARRAGE : pour le " +
    "garder durablement, collez-le dans « Personnalité » de ce bot.",
  "C'est un texte Markdown qui décrit QUI est le bot et COMMENT il s'exprime.",
  "Chaque version enregistrée est conservée (20 dernières) : le bouton « Revenir à la version " +
    "précédente » restaure l'état d'avant le dernier enregistrement.",
];

/**
 * Avertissement FRANC du bloc « Mémoire durable » : ce qui va se passer ET ce
 * qui ne sera PAS touché. Aucun style inline (CSP stricte).
 */
function avertissementMemoire(cible) {
  return [
    `Réinitialiser la mémoire met DE CÔTÉ tous les souvenirs durables de ${cible} (ce qu'elle a retenu de ` +
      "vos échanges). Le fichier de mémoire est ARCHIVÉ (renommé, horodaté) : rien n'est perdu et vous " +
      "pouvez le restaurer à la main.",
    "La mémoire repart ensuite VIDE (l'index de recherche est vidé et se reconstruit tout seul) ; les " +
      "prochaines conversations produiront de nouveaux souvenirs.",
    "Ne sont PAS touchés : la personnalité par défaut (personality.md et son historique) ni l'archive " +
      "« vie antérieure ».",
  ];
}

/**
 * Rappel VISIBLE de ce qu'est l'archive « vie antérieure » — pour ne pas la
 * confondre avec la mémoire courante. Aucun style inline (CSP stricte).
 */
const HERITAGE_HELP = [
  "C'est l'archive d'une VIE ANTÉRIEURE de Yuki (machine Yuki-old, ère OpenClaw) : des souvenirs " +
    "d'AVANT la bascule vers le chatbot maison.",
  "Elle est DÉLIBÉRÉMENT SÉPARÉE de la mémoire courante et n'est JAMAIS fusionnée : ce que vous " +
    "déposez ici ne sera jamais mémorisé comme un souvenir du présent.",
  "Le modèle ne peut que la CONSULTER (lecture seule) ; ce que vous éditez ici s'écrit DIRECTEMENT " +
    "dans le fichier de l'archive, sans passer par la conversation.",
  "⚠️ N'y déposez aucun secret (clé, mot de passe, identifiant) : l'archive est consultable par le " +
    "modèle à la demande.",
];

/**
 * Rappel VISIBLE du statut des règles communes : elles valent pour TOUS les bots,
 * l'utilisateur seul les écrit, Yuki ne peut pas les modifier, et elles priment
 * sur la personnalité comme sur les consignes du bot. Aucun style inline (CSP).
 */
const RULES_HELP = [
  "Règles communes : elles s'appliquent à TOUS les bots et PRIMENT sur la personnalité et sur " +
    "les consignes du bot. Leur bloc est injecté à chaque tour et son en-tête déclare cette " +
    "priorité : en cas de conflit, ce sont elles qui gagnent.",
  "⚠️ Yuki NE PEUT PAS les modifier : elle ne dispose d'aucun outil pour écrire ce fichier, et rien " +
    "dans l'interface ne lui permet de le faire. Vous seul les éditez ici.",
  "Le fichier garde son nom (rules.md, à côté de personality.md dans le volume state) : il est " +
    "lisible à la main. Le chemin affiché sous l'éditeur est le fichier RÉELLEMENT lu et écrit. " +
    "Chaque version enregistrée est conservée (20 dernières).",
];

/** Sous-titre EXACT de la section « Règles communes » (formulation humaine). */
const RULES_SUBTITLE = [
  "S'appliquent à ",
  "tous",
  " les bots et ",
  "priment",
  " sur la personnalité et sur les consignes du bot.",
];

/**
 * BLOC « MÉMOIRE DURABLE » RÉUTILISABLE — monté par `initPersonalityPanel` sur
 * `/config` (mémoire du bot de la PILE) ET par `initMemoryPanel` sur la page
 * d'un bot (mémoire DU BOT affiché, `/api/bots/<id>/memory…`).
 *
 * ⚠️ UN SEUL composant : le second panneau ne réécrit rien. Seul le PRÉFIXE des
 * appels change (`base`) ; les routes, les textes et les garde-fous sont les
 * mêmes — un bot inconnu est refusé par le serveur (404 `bot_inconnu`).
 * ⚠️ CSP stricte : aucun HTML brut, aucun style en ligne.
 */
export function creerBlocMemoire({ base, HolafFetch, HolafModal, botNom = "", onChange }) {
  const cible = botNom === "" ? "Yuki" : botNom;
  const state = {
    // Mémoire durable (archivage récupérable) — chargée séparément.
    memoryEntries: 0,
    memoryArchiveDir: "",
    memoryRecent: [],
    memoryStatus: "",
    memoryLoaded: false,
    // Consolidation hebdomadaire (lot 29) : état, dernier rapport et VERSIONS.
    memoryConsolidation: null,
    memoryStatusEl: null,
  };

  /** Prévient le propriétaire (panneau ou page) qu'il doit redessiner. */
  function signaler() {
    if (typeof onChange === "function") onChange();
  }

  /** Charge l'état de la mémoire durable (nombre d'entrées + dossier + aperçu). */
  async function loadMemory() {
    try {
      const body = await HolafFetch.get(base, { headers: JSON_HEADERS });
      state.memoryEntries = typeof body?.entries === "number" ? body.entries : 0;
      state.memoryArchiveDir = typeof body?.archiveDir === "string" ? body.archiveDir : "";
      // Aperçu des souvenirs récents (données RÉELLES du store, jamais des fausses).
      state.memoryRecent = Array.isArray(body?.recent) ? body.recent : [];
      // Consolidation hebdomadaire : réglages effectifs, dernier rapport et
      // versions archivées. Absente ⇒ la section « versions » n'est pas rendue.
      state.memoryConsolidation =
        body && typeof body.consolidation === "object" && body.consolidation !== null
          ? body.consolidation
          : null;
      state.memoryLoaded = true;
    } catch {
      // La mémoire n'est pas disponible (porte non passée) : le bloc reste discret.
      state.memoryArchiveDir = "";
      state.memoryRecent = [];
      state.memoryConsolidation = null;
      state.memoryLoaded = false;
    }
    signaler();
  }


  /**
   * Archive la mémoire durable et repart d'une mémoire vide.
   * ⚠️ Confirmation explicite via HolafModal (jamais window.confirm) : libellé
   * qui dit CE QUI sera archivé et OÙ, pas un simple « Êtes-vous sûr ? ».
   */
  async function resetMemory() {
    const entries = state.memoryEntries;
    const target = state.memoryArchiveDir || "le dossier d'archive de la mémoire (volume state)";
    const confirmed = await HolafModal.confirm(
      "Archiver puis réinitialiser la mémoire ?",
      `${entries} souvenir(s) enregistré(s) seront déplacés (archivés) dans : ${target}. ` +
        `La mémoire repartira ensuite VIDE. Ne sont PAS touchés : la personnalité de ${cible} ni ` +
        "l'archive « vie antérieure ».",
      { danger: true, confirmText: "Archiver et réinitialiser", cancelText: "Annuler" },
    );
    if (!confirmed) return;
    state.memoryStatus = "Archivage…";
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
    try {
      const body = await HolafFetch.post(base + ROUTE_RESET, {
        headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "memory-reset" },
      });
      if (body?.archived) {
        state.memoryStatus =
          `Mémoire archivée (${body.entries} souvenir(s)) dans ${body.archivePath}. ` +
          "La mémoire est maintenant vide ; les prochains échanges produiront de nouveaux souvenirs.";
      } else {
        state.memoryStatus = apiMessage(null, body?.message ?? "Aucune mémoire à réinitialiser.");
      }
      await loadMemory();
    } catch (error) {
      state.memoryStatus = apiMessage(error, "Réinitialisation impossible.");
    }
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
  }


  /**
   * Met un souvenir DE CÔTÉ (jamais un effacement définitif). Confirmation
   * explicite via HolafModal : le libellé dit CE QUI sera retiré et OÙ il part.
   */
  async function setAsideMemory(entry) {
    const confirmed = await HolafModal.confirm(
      "Mettre ce souvenir de côté ?",
      `« ${entry.text} » sera RETIRÉ de la mémoire active et COPIÉ dans le fichier de mise ` +
        "de côté (memory-set-aside.jsonl, dans le dossier d'archive) : il reste RÉCUPÉRABLE à la " +
        "main. Ce n'est PAS une suppression définitive.",
      { danger: true, confirmText: "Mettre de côté", cancelText: "Annuler" },
    );
    if (!confirmed) return;
    state.memoryStatus = "Mise de côté…";
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
    try {
      const body = await HolafFetch.delete(
        base + ROUTE_ENTRY + encodeURIComponent(entry.id),
        { headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "memory-set-aside" } },
      );
      state.memoryStatus = body?.message ?? "Souvenir mis de côté.";
      await loadMemory();
    } catch (error) {
      state.memoryStatus = apiMessage(error, "Mise de côté impossible.");
    }
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
  }


  /** Date courte (`YYYY-MM-DD`) d'un souvenir, ou sa valeur brute si illisible. */
  function memoryDateLabel(at) {
    const value = String(at ?? "");
    return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value;
  }


  /** Ligne d'aperçu d'un souvenir : date, catégorie, contenu, justification, action. */
  function renderMemoryRow(entry) {
    const row = h("li", { class: "personality-memory__item" });
    const meta = h("div", { class: "personality-memory__meta" }, [
      h("span", {
        class: "personality-memory__date",
        text: memoryDateLabel(entry.at),
      }),
      h("span", {
        class: "badge personality-memory__cat",
        text: String(entry.cat ?? "autre"),
      }),
    ]);
    row.append(meta);
    row.append(h("p", { class: "personality-memory__text", text: String(entry.text ?? "") }));
    if (entry.why) {
      row.append(
        h("p", { class: "config-helper personality-memory__why", text: `Pourquoi : ${entry.why}` }),
      );
    }
    const remove = h("button", {
      class: "button button--danger button--small",
      type: "button",
      text: "Mettre de côté",
    });
    remove.addEventListener("click", () => void setAsideMemory(entry));
    row.append(h("div", { class: "personality-memory__actions" }, [remove]));
    return row;
  }


  /** Aperçu REPLIÉ des souvenirs récents (lecture seule + mise de côté). */
  function renderMemoryRecent() {
    const details = h("details", { class: "personality-memory__recent" }, [
      h("summary", { text: `Souvenirs récents (${state.memoryRecent.length})` }),
    ]);
    details.append(
      h("p", {
        class: "config-helper",
        text:
          `Voici ce que ${cible} a retenu. Vous pouvez mettre un souvenir de côté : il est ` +
          "COPIÉ dans le fichier de mise de côté puis retiré de la mémoire active (récupérable).",
      }),
    );
    const list = h("ul", { class: "personality-memory__list" });
    for (const entry of state.memoryRecent) list.append(renderMemoryRow(entry));
    details.append(list);
    return details;
  }


  /** Date lisible d'une version : `AAAA-MM-JJ HH:MM` (fuseau de la planification). */
  function versionDateLabel(version) {
    const nom = String(version?.nom ?? "");
    const match = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})/.exec(nom);
    return match ? `${match[1]} ${match[2]}:${match[3]}` : nom;
  }


  /**
   * RESTAURE une version de la mémoire (amendement ②).
   * ⚠️ Confirmation via HolafModal : le libellé dit CE QUI sera remplacé et ce
   * qui ne l'est PAS. La restauration est atomique côté serveur et reconstruit
   * l'index de recherche.
   */
  async function restaurerVersion(version) {
    const quand = versionDateLabel(version);
    const confirmed = await HolafModal.confirm(
      "Restaurer cette version de la mémoire ?",
      `La mémoire ACTUELLE sera remplacée par son état du ${quand} ` +
        `(${version?.entreesAvant ?? "?"} souvenir(s)). L'index de recherche sera reconstruit. ` +
        "Ce n'est PAS une suppression : l'état actuel reste archivé dans une version.",
      { danger: true, confirmText: "Restaurer cette version", cancelText: "Annuler" },
    );
    if (!confirmed) return;
    state.memoryStatus = "Restauration…";
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
    try {
      const body = await HolafFetch.post(
        base + ROUTE_VERSIONS + encodeURIComponent(String(version?.nom ?? "")) + ROUTE_RESTORE,
        { headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "memory-version-restore" } },
      );
      state.memoryStatus = body?.message ?? "Mémoire restaurée.";
      await loadMemory();
    } catch (error) {
      state.memoryStatus = apiMessage(error, "Restauration impossible.");
    }
    if (state.memoryStatusEl) state.memoryStatusEl.textContent = state.memoryStatus;
  }


  /** Résumé lisible d'un rapport de consolidation (mesures comprises). */
  function renderMemoryReport(rapport) {
    const details = h("details", { class: "personality-memory__report" }, [
      h("summary", { text: "Dernière passe de consolidation" }),
    ]);
    const quand = String(rapport?.at ?? "");
    const lignes = [
      `Passe du ${quand || "?"}${rapport?.version ? ` (version ${rapport.version})` : ""}.`,
      `${rapport?.entrees ?? 0} entrée(s), ${rapport?.caracteres ?? 0} caractère(s).`,
      `Tokens estimés : ${rapport?.tokensEstimes ?? 0} (${rapport?.mesure?.hypothese ?? "hypothèse inconnue"}).`,
      `Contexte du modèle lourd : ${rapport?.contexteModele ?? 0} tokens ; budget retenu : ${rapport?.budgetTokens ?? 0}.`,
      `${rapport?.lots ?? 0} lot(s), ${rapport?.pourcentContexte ?? 0} % du contexte utilisé.`,
      `Entrées non examinées (plafond de sécurité) : ${rapport?.nonExaminees ?? 0}.`,
      `Résultat : ${rapport?.entreesAvant ?? 0} → ${rapport?.entreesApres ?? 0} entrée(s), ` +
        `${rapport?.operations ?? 0} opération(s) appliquée(s), ${rapport?.signalements ?? 0} signalement(s).`,
    ];
    if (rapport?.refus) {
      lignes.push(`⚠️ Passe REFUSÉE (aucune modification) : ${rapport.refus}`);
    }
    const liste = h("ul", { class: "personality-help" });
    for (const ligne of lignes) liste.append(h("li", { text: ligne }));
    details.append(liste);
    return details;
  }


  /**
   * Bloc « Versions de la mémoire » (amendement ②) : liste des archives de la
   * consolidation hebdomadaire, avec TÉLÉCHARGEMENT et RESTAURATION.
   * Aucun style inline, aucune écriture de HTML brut (CSP stricte).
   */
  function renderMemoryVersions() {
    const consolidation = state.memoryConsolidation;
    if (!consolidation) return null;
    const versions = Array.isArray(consolidation.versions) ? consolidation.versions : [];
    const block = h("section", { class: "personality-memory__versions" });
    block.append(
      h("h4", { class: "personality-memory__versions-title", text: "Versions de la mémoire" }),
    );
    block.append(
      h("p", {
        class: "config-helper",
        text:
          "Chaque passe de consolidation archive l'état d'AVANT dans un dossier daté " +
          `(${consolidation.archiveDir || "memory-archive/consolidation"}). Vous pouvez la ` +
          "TÉLÉCHARGER (fichier memory.jsonl) ou RESTAURER cet état : rien n'est perdu.",
      }),
    );
    const prochain = consolidation.prochainPassage
      ? `Prochaine passe : ${String(consolidation.prochainPassage)} (${consolidation.fuseau}, ${consolidation.cron}).`
      : `Aucune passe armée pour l'instant (${consolidation.fuseau}, ${consolidation.cron}).`;
    block.append(h("p", { class: "config-helper", text: prochain }));
    if (consolidation.dernierRapport) {
      block.append(renderMemoryReport(consolidation.dernierRapport));
    }
    if (versions.length === 0) {
      block.append(
        h("p", {
          class: "config-helper personality-memory__versions-empty",
          text: "Aucune passe archivée pour l'instant : la première version apparaîtra après la prochaine consolidation.",
        }),
      );
      return block;
    }
    const liste = h("ul", { class: "personality-memory__versions-list" });
    for (const version of versions) {
      const row = h("li", { class: "personality-memory__versions-item" });
      row.append(
        h("span", { class: "personality-memory__versions-date", text: versionDateLabel(version) }),
      );
      row.append(
        h("span", {
          class: "config-helper",
          text:
            `${version?.entreesAvant ?? 0} → ${version?.entreesApres ?? 0} entrée(s), ` +
            `${version?.operations ?? 0} opération(s)`,
        }),
      );
      const lien = h("a", {
        class: "button button--ghost button--small",
        href: base + ROUTE_VERSIONS + encodeURIComponent(String(version?.nom ?? "")) + ROUTE_DOWNLOAD,
        download: `memoire-${String(version?.nom ?? "version")}.jsonl`,
        text: "Télécharger",
      });
      const restore = h("button", {
        class: "button button--danger button--small",
        type: "button",
        text: "Restaurer",
      });
      restore.addEventListener("click", () => void restaurerVersion(version));
      row.append(h("div", { class: "personality-memory__actions" }, [lien, restore]));
      liste.append(row);
    }
    block.append(liste);
    return block;
  }


  /**
   * Bloc « Mémoire durable », VISUELLEMENT DISTINCT du formulaire de personnalité
   * (encadré dédié, bouton de danger) : on ne veut pas cliquer dessus par erreur.
   * Aucun style inline (CSP stricte).
   */
  function renderMemoryBlock() {
    const block = h("section", { class: "personality-memory" });
    block.append(
      h("h3", { class: "personality-memory__title", text: "Mémoire durable" }),
    );
    const warning = h("ul", { class: "personality-help personality-memory__warning" });
    for (const line of avertissementMemoire(cible)) warning.append(h("li", { text: line }));
    block.append(warning);

    if (state.memoryLoaded) {
      block.append(
        h("p", {
          class: "config-helper",
          text:
            state.memoryEntries === 0
              ? "Aucune mémoire à réinitialiser pour l'instant."
              : `${state.memoryEntries} souvenir(s) actuellement en mémoire.`,
        }),
      );
      if (state.memoryArchiveDir) {
        block.append(
          h("p", { class: "config-helper personality-memory__path" }, [
            h("span", { text: "Dossier d'archive : " }),
            h("code", { text: state.memoryArchiveDir }),
          ]),
        );
      }
      if (state.memoryRecent.length > 0) {
        block.append(renderMemoryRecent());
      }
    }

    const button = h("button", {
      class: "button button--danger",
      type: "button",
      text: "Réinitialiser la mémoire",
    });
    button.addEventListener("click", () => void resetMemory());
    // Mémoire déjà vide ⇒ aucune archive vide créée : le bouton est désactivé.
    if (state.memoryLoaded && state.memoryEntries === 0) {
      button.disabled = true;
    }

    const actions = h("div", { class: "config-actions" }, [button]);
    state.memoryStatusEl = h("span", { class: "config-save-status", role: "status" });
    state.memoryStatusEl.textContent = state.memoryStatus;
    actions.append(state.memoryStatusEl);
    block.append(actions);
    const versions = renderMemoryVersions();
    if (versions) block.append(versions);
    return block;
  }


  return { state, load: loadMemory, render: renderMemoryBlock };
}

export function initPersonalityPanel({ root, HolafFetch, HolafModal }) {
  // Mémoire durable du bot de la PILE (`/api/memory`) : le MÊME bloc que sur la
  // page d'un bot, seul le préfixe des routes diffère.
  const memoire = creerBlocMemoire({
    base: BASE_MEMOIRE_PILE,
    HolafFetch,
    HolafModal,
    onChange: () => render(),
  });
  const state = {
    text: "",
    chars: 0,
    maxChars: 8000,
    truncated: false,
    history: [],
    error: "",
    status: "",
    loaded: false,
    // Règles communes (éditées UNIQUEMENT par l'utilisateur) — séparées.
    rules: {
      text: "",
      chars: 0,
      maxChars: 8000,
      truncated: false,
      history: [],
      /** Fichier RÉELLEMENT lu et écrit (dit par le serveur, jamais deviné). */
      path: "",
      error: "",
      status: "",
      loaded: false,
      editValue: "",
    },
    // Archive « vie antérieure » (édition/ajout/suppression) — chargée séparément.
    heritage: {
      loaded: false,
      available: false,
      present: false,
      count: 0,
      entries: [],
      maxChars: 20000,
      titreMaxChars: 200,
      dir: "",
      manifest: null,
      /** Clé de l'entrée en cours de modification (`null` = aucune). */
      editingCle: null,
      /** Éditeur d'ajout ouvert. */
      creating: false,
      draft: { titre: "", categorie: "", texte: "" },
      status: "",
    },
  };

  async function load() {
    state.error = "";
    try {
      const body = await HolafFetch.get("/api/self/personality", { headers: JSON_HEADERS });
      state.text = typeof body?.text === "string" ? body.text : "";
      state.chars = typeof body?.chars === "number" ? body.chars : codePointLength(state.text);
      state.maxChars = typeof body?.maxChars === "number" ? body.maxChars : state.maxChars;
      state.truncated = Boolean(body?.truncated);
      state.history = Array.isArray(body?.history) ? body.history : [];
      state.loaded = true;
    } catch (error) {
      state.error = apiMessage(error, "Impossible de charger la personnalité.");
    }
    render();
  }


  /** Charge l'archive « vie antérieure » (synthèse + liste). */
  async function loadHeritage() {
    try {
      const body = await HolafFetch.get("/api/self/heritage", { headers: JSON_HEADERS });
      const info = body?.info ?? {};
      state.heritage.loaded = true;
      state.heritage.available = true;
      state.heritage.present = Boolean(info.present);
      state.heritage.count = typeof info.entries === "number" ? info.entries : 0;
      state.heritage.maxChars =
        typeof info.maxChars === "number" ? info.maxChars : state.heritage.maxChars;
      state.heritage.titreMaxChars =
        typeof info.titreMaxChars === "number" ? info.titreMaxChars : state.heritage.titreMaxChars;
      state.heritage.dir = typeof info.dir === "string" ? info.dir : "";
      state.heritage.manifest = info.manifest ?? null;
      state.heritage.entries = Array.isArray(body?.entries) ? body.entries : [];
    } catch {
      // API absente (porte non passée) ou illisible : la section reste discrète.
      state.heritage.loaded = true;
      state.heritage.available = false;
    }
    render();
  }

  /** Charge les RÈGLES COMMUNES (contenu + historique + fichier édité). */
  async function loadRules() {
    state.rules.error = "";
    try {
      const body = await HolafFetch.get("/api/self/rules", { headers: JSON_HEADERS });
      state.rules.text = typeof body?.text === "string" ? body.text : "";
      state.rules.chars =
        typeof body?.chars === "number" ? body.chars : codePointLength(state.rules.text);
      state.rules.maxChars =
        typeof body?.maxChars === "number" ? body.maxChars : state.rules.maxChars;
      state.rules.truncated = Boolean(body?.truncated);
      state.rules.history = Array.isArray(body?.history) ? body.history : [];
      // Le serveur DIT quel fichier est lu et écrit (fichier du bot, sinon
      // fichier d'instance) : l'interface ne le devine jamais.
      state.rules.path = typeof body?.path === "string" ? body.path : "";
      state.rules.loaded = true;
    } catch (error) {
      state.rules.error = apiMessage(error, "Impossible de charger les règles.");
    }
    render();
  }

  function updateRulesCounter() {
    const length = codePointLength(state.rules.editValue);
    if (state.rulesCounter) {
      state.rulesCounter.textContent = `${length} / ${state.rules.maxChars} caractères`;
    }
    const near = length >= state.rules.maxChars * NEAR_LIMIT_RATIO;
    const over = length > state.rules.maxChars;
    state.rulesCounter?.classList.toggle("personality-counter--warn", near && !over);
    state.rulesCounter?.classList.toggle("personality-counter--over", over);
    if (state.rulesSaveButton) state.rulesSaveButton.disabled = !state.rules.loaded;
  }

  async function saveRules() {
    state.rules.status = "Enregistrement…";
    state.rulesStatusEl.textContent = state.rules.status;
    try {
      const body = await HolafFetch.put("/api/self/rules", {
        headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "rules-save" },
        body: { text: state.rules.editValue },
      });
      state.rules.truncated = Boolean(body?.truncated);
      state.rules.status = body?.truncated
        ? `Enregistré, mais TRONQUÉ à ${body.maxChars ?? state.rules.maxChars} caractères (borne atteinte).`
        : "Enregistré. Les règles seront relues au prochain tour.";
      await loadRules();
      state.rulesStatusEl.textContent = state.rules.status;
    } catch (error) {
      state.rules.status = apiMessage(error, "Échec de l'enregistrement.");
      state.rulesStatusEl.textContent = state.rules.status;
    }
  }

  async function revertRules() {
    const confirmed = await HolafModal.confirm(
      "Revenir à la version précédente des règles ?",
      "Le contenu actuel sera remplacé par la version enregistrée juste avant.",
      { confirmText: "Restaurer" },
    );
    if (!confirmed) return;
    state.rules.status = "Restauration…";
    state.rulesStatusEl.textContent = state.rules.status;
    try {
      await HolafFetch.post("/api/self/rules/revert", {
        headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "rules-revert" },
      });
      state.rules.status = "Version précédente restaurée.";
      await loadRules();
      state.rulesStatusEl.textContent = state.rules.status;
    } catch (error) {
      state.rules.status = apiMessage(error, "Restauration impossible.");
      state.rulesStatusEl.textContent = state.rules.status;
    }
  }

  /** Ouvre l'éditeur sur une entrée existante (lecture fraîche de son contenu). */
  async function openHeritageEditor(cle) {
    state.heritage.status = "Chargement…";
    render();
    try {
      const body = await HolafFetch.get(
        "/api/self/heritage/entry/" + encodeURIComponent(cle),
        { headers: JSON_HEADERS },
      );
      const entry = body?.entry;
      if (!entry) throw new Error("Entrée illisible.");
      state.heritage.editingCle = cle;
      state.heritage.creating = false;
      state.heritage.draft = {
        titre: typeof entry.titre === "string" ? entry.titre : "",
        categorie: typeof entry.categorie === "string" ? entry.categorie : "",
        texte: typeof entry.texte === "string" ? entry.texte : "",
      };
      state.heritage.status = "";
    } catch (error) {
      state.heritage.status = apiMessage(error, "Impossible de lire l'entrée.");
    }
    render();
  }

  /** Ouvre l'éditeur d'AJOUT (entrée vierge). */
  function openHeritageCreator() {
    state.heritage.editingCle = null;
    state.heritage.creating = true;
    state.heritage.draft = { titre: "", categorie: "", texte: "" };
    state.heritage.status = "";
    render();
  }

  /** Ferme l'éditeur sans rien enregistrer. */
  function closeHeritageEditor() {
    state.heritage.editingCle = null;
    state.heritage.creating = false;
    state.heritage.draft = { titre: "", categorie: "", texte: "" };
    state.heritage.status = "";
    render();
  }

  /**
   * Enregistre le brouillon (création ou modification). L'étiquette et la
   * provenance sont RÉAPPLIQUÉES côté serveur : l'UI ne les envoie jamais.
   */
  async function saveHeritage() {
    const draft = state.heritage.draft;
    if (String(draft.titre ?? "").trim().length === 0) {
      state.heritage.status = "Un titre est requis pour enregistrer l'entrée.";
      render();
      return;
    }
    const isNew = state.heritage.creating;
    state.heritage.status = "Enregistrement…";
    render();
    try {
      const url = isNew
        ? "/api/self/heritage/entry"
        : "/api/self/heritage/entry/" + encodeURIComponent(state.heritage.editingCle);
      const opts = {
        headers: {
          ...WRITE_HEADERS,
          "x-yuki-config-flow": isNew ? "heritage-create" : "heritage-save",
        },
        body: { titre: draft.titre, categorie: draft.categorie, texte: draft.texte },
      };
      const body = isNew
        ? await HolafFetch.post(url, opts)
        : await HolafFetch.put(url, opts);
      state.heritage.editingCle = null;
      state.heritage.creating = false;
      state.heritage.draft = { titre: "", categorie: "", texte: "" };
      state.heritage.status = body?.truncated
        ? `Enregistré, mais TRONQUÉ à ${state.heritage.maxChars ?? "?"} caractères (borne atteinte).`
        : isNew
          ? "Entrée ajoutée à l'archive."
          : "Entrée enregistrée.";
      await loadHeritage();
    } catch (error) {
      state.heritage.status = apiMessage(error, "Échec de l'enregistrement.");
      render();
    }
  }

  /**
   * Met de côté une entrée (JAMAIS de suppression définitive). Confirmation
   * explicite via HolafModal (jamais window.confirm) : le libellé dit CE QUI
   * sera retiré et OÙ il part, pas un simple « Êtes-vous sûr ? ».
   */
  async function deleteHeritage(entry) {
    const confirmed = await HolafModal.confirm(
      "Retirer cette entrée de la vie antérieure ?",
      `« ${entry.titre} » (${entry.categorie}) sera RETIRÉE de l'archive active et ` +
        "déplacée dans le sous-dossier « deleted/ » de l'archive : elle reste " +
        "RÉCUPÉRABLE à la main. Ce n'est PAS une suppression définitive.",
      { danger: true, confirmText: "Mettre de côté", cancelText: "Annuler" },
    );
    if (!confirmed) return;
    state.heritage.status = "Mise de côté…";
    render();
    try {
      const body = await HolafFetch.delete(
        "/api/self/heritage/entry/" + encodeURIComponent(entry.cle),
        { headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "heritage-delete" } },
      );
      state.heritage.status = body?.message ?? "Entrée mise de côté.";
      await loadHeritage();
    } catch (error) {
      state.heritage.status = apiMessage(error, "Mise de côté impossible.");
      render();
    }
  }

  function updateCounter() {
    const length = codePointLength(state.editValue);
    state.counter.textContent = `${length} / ${state.maxChars} caractères`;
    const near = length >= state.maxChars * NEAR_LIMIT_RATIO;
    const over = length > state.maxChars;
    state.counter.classList.toggle("personality-counter--warn", near && !over);
    state.counter.classList.toggle("personality-counter--over", over);
    state.saveButton.disabled = !state.loaded;
  }

  async function save() {
    state.status = "Enregistrement…";
    state.statusEl.textContent = state.status;
    try {
      const body = await HolafFetch.put("/api/self/personality", {
        headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "personality-save" },
        body: { text: state.editValue },
      });
      state.truncated = Boolean(body?.truncated);
      state.status = body?.truncated
        ? `Enregistré, mais TRONQUÉ à ${body.maxChars ?? state.maxChars} caractères (borne atteinte).`
        : "Enregistré. La personnalité sera relue au prochain tour.";
      await load();
      state.statusEl.textContent = state.status;
    } catch (error) {
      state.status = apiMessage(error, "Échec de l'enregistrement.");
      state.statusEl.textContent = state.status;
    }
  }

  async function revert() {
    const confirmed = await HolafModal.confirm(
      "Revenir à la version précédente ?",
      "Le contenu actuel sera remplacé par la version enregistrée juste avant.",
      { confirmText: "Restaurer" },
    );
    if (!confirmed) return;
    state.status = "Restauration…";
    state.statusEl.textContent = state.status;
    try {
      await HolafFetch.post("/api/self/personality/revert", {
        headers: { ...WRITE_HEADERS, "x-yuki-config-flow": "personality-revert" },
      });
      state.status = "Version précédente restaurée.";
      await load();
      state.statusEl.textContent = state.status;
    } catch (error) {
      state.status = apiMessage(error, "Restauration impossible.");
      state.statusEl.textContent = state.status;
    }
  }


  function renderHistory() {
    const details = h("details", { class: "personality-history" }, [
      h("summary", { text: `Historique des versions (${state.history.length})` }),
    ]);
    if (state.history.length === 0) {
      details.append(h("p", { class: "config-helper", text: "Aucune version enregistrée pour l'instant." }));
      return details;
    }
    const list = h("ul", { class: "personality-history__list" });
    for (const version of state.history) {
      list.append(
        h("li", { class: "personality-history__item" }, [
          h("span", { class: "personality-history__date", text: String(version.at ?? "") }),
          h("span", { class: "personality-history__chars", text: `${version.chars ?? "?"} car.` }),
          h("pre", { class: "personality-history__preview", text: String(version.preview ?? "") }),
        ]),
      );
    }
    details.append(list);
    return details;
  }

  /** Historique des VERSIONS des règles (aperçus), replié comme celui de la personnalité. */
  function renderRulesHistory() {
    const details = h("details", { class: "personality-history" }, [
      h("summary", { text: `Historique des versions (${state.rules.history.length})` }),
    ]);
    if (state.rules.history.length === 0) {
      details.append(
        h("p", {
          class: "config-helper",
          text: "Aucune version enregistrée pour l'instant.",
        }),
      );
      return details;
    }
    const list = h("ul", { class: "personality-history__list" });
    for (const version of state.rules.history) {
      list.append(
        h("li", { class: "personality-history__item" }, [
          h("span", { class: "personality-history__date", text: String(version.at ?? "") }),
          h("span", { class: "personality-history__chars", text: `${version.chars ?? "?"} car.` }),
          h("pre", { class: "personality-history__preview", text: String(version.preview ?? "") }),
        ]),
      );
    }
    details.append(list);
    return details;
  }

  /**
   * Bloc « Règles communes » — DISTINCT de la personnalité (nature différente :
   * ce sont des consignes qui portent sur TOUS les bots, pas une identité). Le
   * libellé dit la primauté et le fait que Yuki ne peut pas les modifier.
   * Aucun style inline (CSP).
   */
  function renderRulesSection() {
    const block = h("section", { class: "personality-rules" });
    block.append(
      h("h3", {
        class: "personality-rules__title",
        text: "Règles communes",
      }),
      // Sous-titre EXACT : ce que ces règles sont, et sur QUOI elles priment —
      // c'est la formulation la plus compréhensible pour un humain.
      h("p", { class: "personality-rules__subtitle" }, [
        h("span", { text: RULES_SUBTITLE[0] }),
        h("strong", { text: RULES_SUBTITLE[1] }),
        h("span", { text: RULES_SUBTITLE[2] }),
        h("strong", { text: RULES_SUBTITLE[3] }),
        h("span", { text: RULES_SUBTITLE[4] }),
      ]),
    );

    const help = h("ul", { class: "personality-help personality-rules__help" });
    for (const line of RULES_HELP) help.append(h("li", { text: line }));
    block.append(help);

    if (state.rules.error) {
      block.append(
        h("p", { class: "config-banner config-banner--warn", text: state.rules.error }),
      );
    }

    const textarea = h("textarea", {
      class: "config-textarea personality-editor personality-rules__editor",
      spellcheck: "false",
      rows: "12",
      maxlength: String(TEXTAREA_MAXLENGTH),
      "aria-label": "Règles communes (tous les bots)",
    });
    textarea.value = state.rules.text;
    state.rules.editValue = state.rules.text;
    textarea.addEventListener("input", () => {
      state.rules.editValue = textarea.value;
      updateRulesCounter();
    });

    state.rulesCounter = h("span", { class: "personality-counter" });
    state.rulesStatusEl = h("span", { class: "config-save-status", role: "status" });
    state.rulesStatusEl.textContent = state.rules.status;

    state.rulesSaveButton = h("button", {
      class: "button",
      type: "button",
      text: "Enregistrer les règles",
    });
    state.rulesSaveButton.addEventListener("click", () => void saveRules());
    const revertButton = h("button", {
      class: "button button--ghost",
      type: "button",
      text: "Revenir à la version précédente",
    });
    revertButton.addEventListener("click", () => void revertRules());

    const actions = h("div", { class: "config-actions" }, [
      state.rulesSaveButton,
      revertButton,
    ]);
    actions.append(state.rulesCounter);
    actions.append(state.rulesStatusEl);

    block.append(textarea, actions, renderRulesHistory());

    // ⚠️ Fichier RÉELLEMENT lu et écrit (dit par le serveur) : c'est la preuve
    // visible que l'enregistrement n'atterrit pas dans un fichier ignoré.
    if (state.rules.path) {
      block.append(
        h("p", { class: "config-helper personality-rules__path" }, [
          h("span", { text: "Fichier lu et écrit : " }),
          h("code", { text: state.rules.path }),
        ]),
      );
    }

    if (state.rules.truncated) {
      block.append(
        h("p", {
          class: "config-banner config-banner--warn",
          text:
            "Le contenu enregistré dépasse la taille maximale : il est tronqué à la lecture. " +
            "Réduisez-le puis enregistrez à nouveau.",
        }),
      );
    }

    return block;
  }










  /** Ligne d'une entrée d'archive : titre, catégorie, date + actions. */
  function renderHeritageRow(entry) {
    const row = h("li", { class: "personality-heritage__item" });
    const meta = h("div", { class: "personality-heritage__meta" }, [
      h("span", { class: "personality-heritage__titre", text: String(entry.titre ?? entry.id ?? "") }),
      h("span", { class: "badge personality-heritage__cat", text: String(entry.categorie ?? "autre") }),
    ]);
    if (entry.importe_le) {
      meta.append(
        h("span", { class: "personality-heritage__date", text: String(entry.importe_le) }),
      );
    }
    row.append(meta);

    const edit = h("button", { class: "button button--ghost button--small", type: "button", text: "Éditer" });
    edit.addEventListener("click", () => void openHeritageEditor(entry.cle));
    const remove = h("button", { class: "button button--danger button--small", type: "button", text: "Mettre de côté" });
    remove.addEventListener("click", () => void deleteHeritage(entry));
    row.append(h("div", { class: "personality-heritage__actions" }, [edit, remove]));
    return row;
  }

  /** Éditeur d'ajout ou de modification d'une entrée (titre, catégorie, texte). */
  function renderHeritageEditor() {
    const isNew = state.heritage.creating;
    const wrap = h("div", { class: "personality-heritage__editor" });
    wrap.append(
      h("h4", {
        class: "personality-heritage__editor-title",
        text: isNew ? "Nouvelle entrée" : "Modifier l'entrée",
      }),
    );

    wrap.append(h("label", { class: "config-label", text: "Titre" }));
    const titre = h("input", {
      class: "config-input",
      type: "text",
      maxlength: String(state.heritage.titreMaxChars),
      "aria-label": "Titre de l'entrée",
    });
    titre.value = state.heritage.draft.titre;
    titre.addEventListener("input", () => {
      state.heritage.draft.titre = titre.value;
    });
    wrap.append(titre);

    wrap.append(
      h("label", {
        class: "config-label",
        text: "Catégorie (facultatif — ex. identite, profil, relations, reves)",
      }),
    );
    const categorie = h("input", {
      class: "config-input",
      type: "text",
      maxlength: "64",
      "aria-label": "Catégorie de l'entrée",
    });
    categorie.value = state.heritage.draft.categorie;
    categorie.addEventListener("input", () => {
      state.heritage.draft.categorie = categorie.value;
    });
    wrap.append(categorie);

    wrap.append(h("label", { class: "config-label", text: "Contenu" }));
    const textarea = h("textarea", {
      class: "config-textarea personality-heritage__textarea",
      spellcheck: "false",
      rows: "12",
      "aria-label": "Contenu de l'entrée",
    });
    textarea.value = state.heritage.draft.texte;
    textarea.addEventListener("input", () => {
      state.heritage.draft.texte = textarea.value;
    });
    wrap.append(textarea);

    const save = h("button", {
      class: "button",
      type: "button",
      text: isNew ? "Ajouter à l'archive" : "Enregistrer",
    });
    save.addEventListener("click", () => void saveHeritage());
    const cancel = h("button", { class: "button button--ghost", type: "button", text: "Annuler" });
    cancel.addEventListener("click", closeHeritageEditor);
    wrap.append(h("div", { class: "config-actions" }, [save, cancel]));
    wrap.append(
      h("p", {
        class: "config-helper",
        text:
          "L'étiquette « vie antérieure — ne pas fusionner » et la provenance (Yuki-old, OpenClaw) " +
          "sont appliquées AUTOMATIQUEMENT à l'enregistrement : vous ne pouvez pas les oublier.",
      }),
    );
    return wrap;
  }

  /**
   * Bloc « Vie antérieure » : édition, ajout et mise de côté des entrées de
   * l'archive — VISUELLEMENT DISTINCT du formulaire de personnalité et du bloc
   * « Mémoire durable ». Aucun style inline (CSP stricte).
   */
  function renderHeritageSection() {
    const block = h("section", { class: "personality-heritage" });
    block.append(h("h3", { class: "personality-heritage__title", text: "Vie antérieure" }));

    const help = h("ul", { class: "personality-help personality-heritage__help" });
    for (const line of HERITAGE_HELP) help.append(h("li", { text: line }));
    block.append(help);

    if (!state.heritage.available) {
      block.append(
        h("p", {
          class: "config-helper",
          text:
            "L'archive « vie antérieure » n'est pas disponible pour l'instant. Elle est mise en " +
            "place au démarrage de Yuki ; rechargez cette page une fois Yuki prête.",
        }),
      );
      return block;
    }

    if (state.heritage.count === 0) {
      block.append(
        h("p", {
          class: "config-helper personality-heritage__empty",
          text:
            "Archive VIDE pour l'instant : elle ne contiendra rien tant que vous n'y déposerez " +
            "pas d'entrée. C'est normal — ce n'est PAS une erreur.",
        }),
      );
    } else {
      block.append(
        h("p", {
          class: "config-helper",
          text: `${state.heritage.count} entrée(s) dans l'archive « vie antérieure ».`,
        }),
      );
      const list = h("ul", { class: "personality-heritage__list" });
      for (const entry of state.heritage.entries) list.append(renderHeritageRow(entry));
      block.append(list);
    }

    if (state.heritage.creating || state.heritage.editingCle !== null) {
      block.append(renderHeritageEditor());
    }

    const add = h("button", { class: "button button--ghost", type: "button", text: "Ajouter une entrée" });
    add.addEventListener("click", openHeritageCreator);
    const actions = h("div", { class: "config-actions" }, [add]);
    if (state.heritage.dir) {
      actions.append(
        h("span", { class: "config-helper personality-heritage__path" }, [
          h("span", { text: "Dossier : " }),
          h("code", { text: state.heritage.dir }),
        ]),
      );
    }
    block.append(actions);

    state.heritage.statusEl = h("span", { class: "config-save-status", role: "status" });
    state.heritage.statusEl.textContent = state.heritage.status;
    block.append(state.heritage.statusEl);
    return block;
  }

  function render() {
    root.textContent = "";

    const wrap = h("section", { class: "config-group personality-panel" });
    wrap.append(
      h("div", { class: "config-group__head" }, [
        h("h2", {
          class: "config-group__title",
          text: "Personnalité par défaut et règles communes (réglages d'instance)",
        }),
      ]),
    );

    // ⚠️ PAS d'avatar ici : il est PAR BOT (lot 34) et se règle dans l'onglet
    // « Général » de la page du bot.

    // Les règles communes précèdent la personnalité (nature différente : des
    // consignes qui portent sur TOUS les bots, injectées AVANT l'identité).
    wrap.append(renderRulesSection());

    // ⚠️ `personality.md` n'est plus « la » personnalité : le titre le dit.
    wrap.append(
      h("h3", {
        class: "personality-rules__title",
        text: "Personnalité par défaut (utilisée quand un bot n'a pas de personnalité)",
      }),
    );

    const help = h("ul", { class: "personality-help" });
    for (const line of BOOTSTRAP_HELP) help.append(h("li", { text: line }));
    wrap.append(help);

    if (state.error) {
      wrap.append(h("p", { class: "config-banner config-banner--warn", text: state.error }));
    }

    const textarea = h("textarea", {
      class: "config-textarea personality-editor",
      spellcheck: "false",
      rows: "16",
      maxlength: String(TEXTAREA_MAXLENGTH),
      "aria-label": "Personnalité par défaut (utilisée quand un bot n'a pas de personnalité)",
    });
    textarea.value = state.text;
    state.editValue = state.text;
    textarea.addEventListener("input", () => {
      state.editValue = textarea.value;
      updateCounter();
    });

    state.counter = h("span", { class: "personality-counter" });
    state.statusEl = h("span", { class: "config-save-status", role: "status" });
    state.statusEl.textContent = state.status;

    state.saveButton = h("button", {
      class: "button",
      type: "button",
      text: "Enregistrer",
    });
    state.saveButton.addEventListener("click", () => void save());
    const revertButton = h("button", {
      class: "button button--ghost",
      type: "button",
      text: "Revenir à la version précédente",
    });
    revertButton.addEventListener("click", () => void revert());

    const actions = h("div", { class: "config-actions" }, [state.saveButton, revertButton]);
    actions.append(state.counter);
    actions.append(state.statusEl);

    wrap.append(textarea, actions, renderHistory());
    wrap.append(memoire.render());
    wrap.append(renderHeritageSection());

    if (state.truncated) {
      wrap.append(
        h("p", {
          class: "config-banner config-banner--warn",
          text:
            "Le contenu enregistré dépasse la taille maximale : il est tronqué à la lecture. " +
            "Réduisez-le puis enregistrez à nouveau.",
        }),
      );
    }

    root.append(wrap);
    updateCounter();
    state.statusEl.textContent = state.status;
    updateRulesCounter();
  }

  render();
  void load();
  void memoire.load();
  void loadHeritage();
  void loadRules();
  return { refresh: load };
}

/**
 * PANNEAU « MÉMOIRE DURABLE » D'UN BOT — monté dans l'onglet « Mémoire » de
 * `/bots?b=<id>`.
 *
 * ⚠️ C'est le MÊME composant que le bloc de `/config` (`creerBlocMemoire`) : seul
 * le préfixe des routes change (`/api/bots/<id>/memory`). La mémoire affichée est
 * donc CELLE DU BOT, jamais celle de la pile — et un identifiant inconnu est un
 * refus du serveur (404 `bot_inconnu`), jamais un repli silencieux.
 * ⚠️ Aucun réglage nouveau : c'est de la LECTURE (plus l'archivage récupérable et
 * la mise de côté, déjà proposés sur `/config`).
 * ⚠️ Sans identifiant de bot, rien n'est monté : on n'affiche jamais la mémoire
 * d'un autre en laissant croire qu'elle est à lui.
 */
export function initMemoryPanel({ root, HolafFetch, HolafModal, botId, botNom = "" }) {
  const identifiant = String(botId ?? "").trim();
  if (identifiant === "" || !root) return { refresh: async () => undefined };
  const bloc = creerBlocMemoire({
    base: "/api/bots/" + encodeURIComponent(identifiant) + "/memory",
    HolafFetch,
    HolafModal,
    botNom: typeof botNom === "string" && botNom !== "" ? botNom : identifiant,
    onChange: () => dessiner(),
  });
  function dessiner() {
    root.textContent = "";
    root.append(bloc.render());
  }
  dessiner();
  void bloc.load();
  return {
    refresh: async () => {
      await bloc.load();
      dessiner();
    },
  };
}
