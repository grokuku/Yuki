// Yuki — PASTILLES D'APPELS D'OUTILS dans le fil (« ⚡ Lecture ×3 »).
//
// ⚠️ CE QUE C'EST : la trace VISIBLE des actions que Yuki lance pendant un tour
// (lire un fichier, lancer une commande, générer une image, déléguer…). Sans
// elle, le fil montrait une réponse sans dire par quoi elle était passée : un
// tour qui échouait au milieu d'un outil ressemblait à une réponse vide.
//
// ⚠️ REPLIÉ PAR DÉFAUT : la pastille est une ligne discrète ; les ARGUMENTS et
// le RÉSULTAT ne sont construits qu'au PREMIER dépliage (simple clic ou clavier
// Entrée/Espace, ou double-clic) — un flux qui enchaîne vingt appels ne coûte
// donc rien à l'affichage.
//
// ⚠️ REGROUPEMENT ×N : deux appels IDENTIQUES et CONSÉCUTIFS fusionnent sur la
// MÊME pastille (« ⚡ Lecture ×3 ») ; un appel différent — ou n'importe quel
// message intercalé — coupe le groupe et la même action repart sur une NOUVELLE
// pastille (jamais de total agrégé à distance). La règle appartient à la brique
// (`canMerge` / `mergeCalls` / `groupToolCalls`), pas à Yuki.
//
// ⚠️ LA BRIQUE POSSÈDE L'ARBRE et l'ÉTAT (icône, libellé, détail, pliage,
// clic/clavier) ; Yuki possède l'APPARENCE (classes `tool-chip*`, voir
// `styles.css`) et ses LIBELLÉS (table ci-dessous). Aucun style n'est imposé par
// la brique : on lui passe `collapsedStyle`/`expandedStyle` VIDES.
//
// ⚠️ MUETTE : les trames `tool_call` / `tool_result` sont des trames de CONTRÔLE
// éphémères (aucun `seq`, jamais bufferisées). Rien ici n'est prononcé par la
// synthèse vocale, et rien n'entre dans le texte de la réponse.
//
// ⚠️ APRÈS RECHARGEMENT : les pastilles reviennent depuis le transcript
// (`TranscriptEntry.tools`, relu dans les messages persistés par le SDK) — la
// fonction `restore` les reconstruit à la MÊME place, avec le même regroupement.
//
// Rendu PUREMENT DOM (`textContent` via la brique), aucun `innerHTML`, aucun
// style en ligne (CSP `style-src 'self'`).

import HolafChatToolChip from "./vendor/holaf/holaf-chat-toolchip.js";

/** Classe de la pastille (l'élément est créé et possédé par Yuki). */
export const TOOL_CHIP_CLASS = "tool-chip";

/** Classes des ENFANTS de la pastille (injectées dans la brique). */
export const TOOL_CHIP_CLASSES = Object.freeze({
  icon: "tool-chip__icon",
  label: "tool-chip__label",
  detail: "tool-chip__detail",
});

/**
 * Libellés de la pastille (voir `activity.js` : les textes d'interface de Yuki
 * sont des constantes françaises exportées, il n'y a pas de moteur i18n à clés).
 */
export const TOOL_CHIP_LABELS = Object.freeze({
  /** Texte du compteur : le libellé arrive DÉJÀ préfixé du ⚡ par la brique. */
  actionCount: ({ label, count }) => `${label} ×${count}`,
  /** Appel sans argument. */
  noArgs: "aucun argument",
  /** Suffixe de troncature (arguments/résultat bornés à l'affichage). */
  truncated: "… (tronqué pour l'affichage)",
  /** En-têtes du détail déplié. */
  args: "Arguments",
  result: "Résultat",
  error: "Échec de l'outil",
  /** Infobulle (ce que fait le clic). */
  hint: "Cliquer pour voir les arguments et le résultat.",
});

/**
 * Libellé COURT (2-3 mots) par outil — français, comme le reste de l'interface.
 * Un outil absent de la table s'affiche sous son NOM TECHNIQUE (jamais vide).
 */
export const TOOL_SHORT_LABELS = Object.freeze({
  // Outils de Yuki (noms français du registre local).
  lire_fichier: "Lecture",
  lister_fichiers: "Liste de fichiers",
  run_command: "Commande",
  capturer_ecran: "Capture d'écran",
  generer_image: "Image",
  consulter_workflow: "Workflow image",
  delegate: "Délégation",
  job_status: "État du job",
  cancel_job: "Arrêt du job",
  steer_job: "Consigne au job",
  lister_agents: "Liste des machines",
  etat_agent: "État d'une machine",
  lister_secrets: "Liste des secrets",
  demander_secret: "Demande de secret",
  recuperer_fichier: "Récupération de fichier",
  deposer_fichier: "Dépôt de fichier",
  envoyer_fichier: "Envoi de fichier",
  envoyer_message: "Envoi de message",
  publier_dans_canal: "Publication",
  programmer_envoi: "Programmation d'envoi",
  planifier_tache: "Planification",
  lister_taches: "Liste des tâches",
  modifier_tache: "Modification de tâche",
  supprimer_tache: "Suppression de tâche",
  memoriser_consigne: "Mémorisation",
  ajouter_fait: "Ajout de fait",
  lister_consignes: "Liste des consignes",
  oublier_consigne: "Oubli de consigne",
  archive_vie_anterieure: "Archive personnelle",
  recherche_libraire: "Recherche documentaire",
  liste_libraire: "Liste documentaire",
  lire_libraire: "Lecture documentaire",
  archive_libraire: "Archivage documentaire",
  lire_page_web: "Lecture web",
  capture_libraire: "Archive web",
  // Outils génériques du SDK (l'hôte peut en activer d'autres).
  read_file: "Lecture",
  write_file: "Écriture",
  edit_file: "Édition",
  list_files: "Liste de fichiers",
  bash: "Commande",
  glob: "Recherche de fichiers",
  grep: "Recherche",
  web_search: "Recherche web",
  fetch: "Requête web",
});

/** Bornes du détail (arguments courts, résultat plus long). */
const ARGS_MAX_CHARS = 1500;
const RESULT_MAX_CHARS = 4000;

/**
 * Préfixe des outils venus d'un SERVEUR MCP (`mcp_<serveur>_<outil>`).
 * ⚠️ Miroir de `PREFIXE_OUTIL_MCP` (`src/llm/tool-policy.ts`) : c'est la seule
 * marque qui distingue un outil MCP d'un outil maison dans les trames
 * `tool_call` / `tool_result` (elles ne portent que le nom de l'outil).
 */
export const PREFIXE_LIBELLE_MCP = "mcp_";

/**
 * Libellé AFFICHÉ d'un outil : sa traduction courte, sinon son nom technique.
 *
 * ⚠️ Un outil MCP n'a PAS de traduction écrite à la main — son nom vient du
 * serveur (`mcp_<serveur>_<outil>`, découvert au démarrage) et la pastille
 * n'afficherait qu'un identifiant technique (`mcp_comfy_local_creer_image`).
 * On rend donc la même information en LISIBLE : « MCP · comfy local creer image ».
 * Les parties ne sont PAS coupées en serveur/outil : le nom exposé ne dit pas
 * où s'arrête le serveur (`_` est un séparateur dans les deux).
 *
 * @param {string} name nom technique de l'appel
 * @returns {string}
 */
export function toolChipLabel(name) {
  const brut = typeof name === "string" ? name.trim() : "";
  if (brut.startsWith(PREFIXE_LIBELLE_MCP)) {
    const reste = brut.slice(PREFIXE_LIBELLE_MCP.length).replace(/_+/gu, " ").trim();
    return reste === "" ? "Outil MCP" : `MCP · ${reste}`;
  }
  return HolafChatToolChip.shortToolLabel(brut, TOOL_SHORT_LABELS);
}

/**
 * Détail déplié d'un groupe d'appels : arguments puis résultat, en TEXTE
 * (la brique tronque, l'appelant ne fabrique aucun balisage).
 * @param {Array<{name?: string, args?: string, result?: string, isError?: boolean}>} calls
 * @returns {string}
 */
export function toolChipDetail(calls) {
  const list = Array.isArray(calls) ? calls : [];
  const blocks = [];
  for (const call of list) {
    const lines = [];
    // Plusieurs appels FUSIONNÉS : on repère chaque bloc (« Lecture 2/3 ») — sans
    // lui, deux résultats identiques se suivraient sans qu'on sache lequel est
    // lequel.
    if (list.length > 1) {
      lines.push(`${toolChipLabel(call.name)} ${list.indexOf(call) + 1}/${list.length}`);
    }
    lines.push(
      `${TOOL_CHIP_LABELS.args}\n${HolafChatToolChip.clipArgs(
        call.args,
        ARGS_MAX_CHARS,
        TOOL_CHIP_LABELS,
      )}`,
    );
    if (call.isError === true) lines.push(TOOL_CHIP_LABELS.error);
    if (typeof call.result === "string" && call.result !== "") {
      lines.push(
        `${TOOL_CHIP_LABELS.result}\n${HolafChatToolChip.clipDetail(
          call.result,
          RESULT_MAX_CHARS,
          TOOL_CHIP_LABELS,
        )}`,
      );
    }
    blocks.push(lines.join("\n\n"));
  }
  return blocks.join("\n\n");
}

/**
 * Gère les pastilles d'outils d'un fil.
 *
 * @param {object} deps
 * @param {HTMLElement} deps.container conteneur du fil (`#conversation`).
 * @param {Document} [deps.doc] document (injectable pour les tests).
 * @returns {{
 *   showCall(frame: object, anchor: Node|null): HTMLElement|null,
 *   showResult(frame: object): void,
 *   restore(tools: Array, anchor: Node|null): void,
 *   reset(): void,
 * }}
 */
export function createToolChips({ container, doc } = {}) {
  if (!container) throw new Error("createToolChips : conteneur absent");
  const document_ = doc ?? container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!document_) throw new Error("createToolChips : document absent");

  /**
   * Groupes par run : `runId → [{ element, ctrl, calls }]` (le DERNIER groupe est
   * celui qui peut encore fusionner). Un appel n'est retenu que par son groupe.
   */
  const runs = new Map();
  /** `callId → { group, call }` : corrélation appel → résultat (trame `tool_result`). */
  const byCallId = new Map();

  function groupsOf(runId) {
    let groups = runs.get(runId);
    if (!groups) {
      groups = [];
      runs.set(runId, groups);
    }
    return groups;
  }

  function insertBefore(el, anchor) {
    if (anchor && anchor.parentNode === container) container.insertBefore(el, anchor);
    else container.appendChild(el);
  }

  /**
   * Crée une pastille pour un groupe de `calls` et l'insère AVANT `anchor`
   * (la bulle du message qui suit les appels — même place qu'en direct).
   */
  function buildChip(calls, count, anchor, runId) {
    const label = toolChipLabel(calls[0]?.name ?? "");
    const group = { calls, ctrl: null, element: null };
    const ctrl = HolafChatToolChip.createToolChip({
      doc: document_,
      className: TOOL_CHIP_CLASS,
      dataset: { tool: String(calls[0]?.name ?? "") },
      call: { label, count, shortSource: String(calls[0]?.name ?? "") },
      labels: TOOL_CHIP_LABELS,
      classNames: TOOL_CHIP_CLASSES,
      // ⚠️ AUCUN style imposé : l'apparence est celle de Yuki (`styles.css`).
      collapsedStyle: {},
      expandedStyle: {},
      title: TOOL_CHIP_LABELS.hint,
      // Le détail est construit UNE fois, au premier dépliage (avec le résultat
      // arrivé entre-temps) : aucun coût pendant le flux.
      onDetail: () => toolChipDetail(group.calls),
    });
    if (!ctrl) return null;
    group.ctrl = ctrl;
    group.element = ctrl.getElement();
    insertBefore(group.element, anchor);
    if (runId !== undefined) groupsOf(runId).push(group);
    for (const call of calls) {
      if (typeof call.id === "string" && call.id !== "") byCallId.set(call.id, { group, call });
    }
    return group;
  }

  /**
   * Trame `tool_call` : ajoute (ou FUSIONNE ×N) une pastille pour l'appel qui
   * démarre. `anchor` = la bulle du message en cours (facultatif) : les
   * pastilles d'un tour se placent juste AU-DESSUS de sa réponse.
   */
  function showCall(frame, anchor = null) {
    if (!frame || typeof frame.tool !== "string" || frame.tool === "") return null;
    const runId = typeof frame.runId === "string" ? frame.runId : "";
    const call = {
      id: typeof frame.callId === "string" ? frame.callId : "",
      name: frame.tool,
      ...(typeof frame.args === "string" && frame.args !== "" ? { args: frame.args } : {}),
    };
    const groups = groupsOf(runId);
    const last = groups.length > 0 ? groups[groups.length - 1] : null;
    const label = toolChipLabel(call.name);
    if (last) {
      const previous = last.calls[last.calls.length - 1];
      if (HolafChatToolChip.canMerge({ label: toolChipLabel(previous?.name) }, { label })) {
        const merged = HolafChatToolChip.mergeCalls(
          { label: toolChipLabel(previous?.name), count: last.calls.length },
          { label, count: 1 },
        );
        last.calls.push(call);
        if (call.id !== "") byCallId.set(call.id, { group: last, call });
        HolafChatToolChip.applyChipMerged(
          last.element,
          merged.label,
          merged.count,
          { labels: TOOL_CHIP_LABELS, classNames: TOOL_CHIP_CLASSES },
        );
        return last.element;
      }
    }
    const group = buildChip([call], 1, anchor, runId);
    return group ? group.element : null;
  }

  /**
   * Trame `tool_result` : le résultat entre dans le groupe de l'appel. Si la
   * pastille est DÉJÀ dépliée, son détail est réécrit pour l'afficher tout de
   * suite ; sinon il sera construit au premier dépliage (aucun re-render).
   */
  function showResult(frame) {
    if (!frame || typeof frame.callId !== "string") return;
    const record = byCallId.get(frame.callId);
    if (!record) return;
    if (typeof frame.result === "string" && frame.result !== "") {
      record.call.result = frame.result;
    }
    if (frame.isError === true) record.call.isError = true;
    const ctrl = record.group.ctrl;
    if (ctrl && ctrl.isExpanded()) ctrl.setDetail(toolChipDetail(record.group.calls));
  }

  /**
   * Reconstruit les pastilles depuis le TRANSCRIPT (`entry.tools`) : même
   * regroupement ×N qu'en direct (règle de la brique), même place — juste avant
   * la bulle du message qui les suit.
   * @param {Array} tools appels persistés (`{id, name, args?, result?, isError?}`)
   * @param {Node|null} anchor bulle du message qui suit
   */
  function restore(tools, anchor = null) {
    const list = Array.isArray(tools) ? tools.filter((tool) => tool && typeof tool.name === "string") : [];
    if (list.length === 0) return;
    const groups = HolafChatToolChip.groupToolCalls(
      list.map((tool) => ({ label: toolChipLabel(tool.name), count: 1 })),
    );
    for (const group of groups) {
      buildChip(list.slice(group.from, group.to + 1), group.count, anchor, undefined);
    }
  }

  /** Oublie tout (le fil est reconstruit depuis un snapshot) : aucun nœud retenu. */
  function reset() {
    runs.clear();
    byCallId.clear();
  }

  return { showCall, showResult, restore, reset };
}
