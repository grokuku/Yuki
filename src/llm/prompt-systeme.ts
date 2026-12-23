/**
 * COMPOSITION DU PROMPT SYSTÈME — le point UNIQUE d'assemblage (défaut du
 * 2026-11-13).
 *
 * Un tour reçoit UN prompt système, mais il est fait de blocs de NATURES
 * DIFFÉRENTES, et c'est ce qui manquait :
 *
 *  1. **l'identité** — le NOM du bot, injecté depuis le registre. Un nom écrit
 *     en dur dans un prompt (« tu es Yuki ») est faux pour tout autre bot : même
 *     famille de bug que les replis vers le bot historique qu'on a retirés ;
 *  2. **la personnalité** — un bloc SÉPARÉ (`prompts.personnalite`), édité par
 *     l'utilisateur. La composer à part fait qu'éditer la personnalité ne touche
 *     JAMAIS le prompt système (ni la liste d'outils) ;
 *  3. **le prompt système** du rôle (`prompts.light` / `prompts.heavy`), éditable
 *     lui aussi : consignes d'exécution ;
 *  4. **la liste d'outils** — GÉNÉRÉE à chaque composition depuis
 *     l'`allowlistFinale` RÉELLE du bot (`toolAllowlist`/`toolAllowlistForChat`,
 *     `src/llm/tool-policy.ts`). Elle n'est donc jamais figée dans un texte : un
 *     outil ajouté apparaît, un outil retiré disparaît, sans réédition.
 *
 * ⚠️ ORDRE : identité, personnalité, prompt système, outils. Le prompt système
 * peut donc parler de « la personnalité » (avant lui) et du bloc `<outils>`
 * (après lui) sans ambiguïté.
 *
 * ⚠️ Aucun import SDK/typebox : données pures, testable sans SDK.
 */

import { PREFIXE_AGENT_MCP, PREFIXE_NOM_OUTIL_MCP } from "../mcp/noms.js";

/** Balise du bloc d'identité (nom du bot). */
export const IDENTITY_TAG = "identite";
/** Balise du bloc de personnalité (texte édité par l'utilisateur). */
export const PERSONALITY_TAG = "personnalite";
/** Balise du bloc d'outils (liste GÉNÉRÉE). */
export const TOOLS_TAG = "outils";

/**
 * PHRASE de chaque outil — ce que la liste générée annonce.
 *
 * ⚠️ Une phrase, pas seulement un nom : un nom seul n'apprend rien au modèle et
 * c'est la phrase qui décide de l'usage. ⚠️ Un outil AJOUTÉ sans phrase ne
 * disparaît pas pour autant : `phraseOutil` rend un repli explicite (voir
 * `PHRASE_OUTIL_INCONNU`), sinon un nouvel outil serait invisible — exactement le
 * défaut qu'on ferme.
 */
export const PHRASES_OUTILS: Readonly<Record<string, string>> = {
  // Lecture du volume de travail (builtins)
  read: "Lire le contenu d'un fichier du volume de travail.",
  ls: "Lister le contenu d'un dossier du volume de travail.",
  grep: "Chercher un motif dans les fichiers du volume de travail.",
  find: "Trouver des fichiers par leur nom dans le volume de travail.",
  // Délégation au worker lourd
  delegate:
    "Confier une tâche longue (ou toute action sur une machine) à un worker lourd, en arrière-plan.",
  job_status: "Consulter l'avancement d'un job délégué.",
  cancel_job: "Interrompre un job délégué.",
  steer_job: "Transmettre une consigne à un job déjà lancé, sans l'interrompre.",
  // Action sur les machines appairées (worker lourd)
  run_command: "Exécuter une commande shell sur une machine appairée.",
  capturer_ecran: "Prendre une capture d'écran d'une machine appairée.",
  // Annuaire et coffre
  lister_agents: "Lister les agents (machines appairées) accessibles.",
  etat_agent: "Donner l'état d'un agent appairé (en ligne, hors ligne).",
  lister_secrets: "Lister les NOMS des secrets du coffre (jamais les valeurs).",
  demander_secret:
    "Demander une valeur secrète à l'utilisateur par une fenêtre de saisie (la valeur ne passe jamais par toi).",
  // Archives et libraire
  archive_vie_anterieure: "Consulter l'archive « vie antérieure » (lecture seule).",
  chercher_conversations_archivees:
    "Chercher dans les conversations mises de côté (plein texte, lecture seule).",
  recherche_libraire: "Chercher dans la bibliothèque documentaire et sur le web.",
  liste_libraire: "Lister les documents disponibles dans le libraire.",
  lire_libraire: "Lire un document du libraire.",
  archive_libraire: "Faire archiver un document ou une page par le libraire.",
  lire_page_web: "Lire le TEXTE d'une page web (jamais une capture).",
  capture_libraire: "Capturer le rendu visuel d'une page web.",
  // Images
  generer_image: "Générer une image à partir d'une description (serveur ComfyUI).",
  consulter_workflow: "Lire les consignes d'écriture du workflow d'image retenu.",
  // Conversation et envois
  publier_dans_canal: "Publier un message (et des fichiers) dans un autre canal suivi.",
  envoyer_fichier: "Envoyer un fichier de la conversation à l'utilisateur.",
  envoyer_message: "Publier un message tout de suite, avant la fin de la réponse.",
  programmer_envoi: "Programmer un envoi ou un RAPPEL à une heure dite.",
  planifier_tache: "Planifier une tâche qui réveillera un agent plus tard (ponctuelle ou récurrente).",
  lister_taches: "Lister les tâches planifiées que tu as créées (horaire, état, raison d'extinction).",
  modifier_tache: "Modifier une tâche planifiée que tu as créée (horaire, récurrence, instruction, fin).",
  supprimer_tache: "Supprimer définitivement une tâche planifiée que tu as créée.",
  // Fichiers des machines appairées
  recuperer_fichier: "Récupérer un fichier depuis une machine appairée.",
  deposer_fichier: "Déposer un fichier sur une machine appairée.",
  lister_fichiers: "Lister les pièces jointes de la conversation (identifiants compris).",
  lire_fichier: "Lire le contenu d'une pièce jointe.",
  // Consignes durables (elles s'appliquent à CHAQUE tour, ce n'est pas la mémoire)
  memoriser_consigne:
    "Enregistrer une CONSIGNE durable (instruction impérative, ex. « ne refais plus jamais ça ») : elle sera injectée à chaque tour.",
  ajouter_fait:
    "Enregistrer un FAIT durable (information déclarative, ex. « mon NAS est à 10.0.0.5 ») : il sera injecté à chaque tour.",
  lister_consignes: "Relire les consignes et les faits durables enregistrés pour ce bot.",
  oublier_consigne:
    "Supprimer une consigne ou un fait durable (refusé si plusieurs entrées correspondent).",
};

/** Phrase de repli d'un outil sans description enregistrée (jamais muet). */
export const PHRASE_OUTIL_INCONNU =
  "Outil disponible dont la description n'est pas encore enregistrée.";

/**
 * Phrase des OUTILS MCP (`mcp_<serveur>_<outil>`, lot 3).
 *
 * ⚠️ GÉNÉRIQUE PAR GROUPE, et c'est assumé : leurs noms viennent des SERVEURS
 * déclarés par le bot et ne sont connus qu'au démarrage — aucune table écrite à
 * la main ne peut les énumérer. La description RÉELLE de chaque outil (celle du
 * serveur, reprise telle quelle dans sa définition d'outil) part au modèle avec
 * l'outil ; ici, on dit seulement ce qu'est la famille et qu'elle obéit aux mêmes
 * règles que les autres outils.
 */
export const PHRASE_OUTIL_MCP =
  "Outil d'un serveur MCP déclaré pour ce bot (sa description exacte est celle " +
  "que le serveur annonce, jointe à l'outil) : il s'appelle comme n'importe quel " +
  "outil, avec les arguments attendus par son serveur.";

/**
 * Phrase de l'outil UNIQUE d'un serveur en « agent dédié » (`agent_mcp_<serveur>`,
 * case `mcp.serveurs[].agentDedie`).
 *
 * ⚠️ Le nom du serveur ne dit pas ce qu'il sait faire : la description JOINTE à
 * l'outil porte les groupes d'outils annoncés par `tools/list` (jamais ici, où le
 * serveur n'est pas connu au moment de compiler la phrase). Ce que cette phrase
 * DOIT dire, en revanche : que cet outil est le SEUL chemin vers ce serveur, et
 * comment l'appeler (`demande` + `contexte`, le sous-agent ne voyant pas la
 * conversation) — sinon un modèle peut croire qu'il n'a aucun moyen d'agir sur le
 * serveur MCP.
 */
export const PHRASE_AGENT_MCP =
  "Outil unique d'un serveur MCP confié à un AGENT DÉDIÉ (nommé `agent_mcp_<serveur>`) : " +
  "c'est le SEUL moyen d'agir sur ce serveur — ses outils ne sont pas exposés ici, " +
  "l'agent dédié les utilise dans son propre contexte. Appelle-le avec « demande » " +
  "(ce que tu veux obtenir, en langage naturel) et « contexte » (les faits qu'il ne " +
  "peut pas deviner : identifiants, chemins, valeurs), car il ne voit PAS la " +
  "conversation. Sa description, jointe à l'outil, dit ce que le serveur sait faire.";

/**
 * Phrase d'un outil (repli explicite si sa description manque).
 *
 * ⚠️ Un outil MCP ne tombe JAMAIS sur `PHRASE_OUTIL_INCONNU` : le préfixe `mcp_`
 * est reconnu (`src/mcp/noms.ts`), sinon la liste d'outils du prompt annoncerait
 * « description pas encore enregistrée » pour un outil parfaitement décrit.
 */
export function phraseOutil(nom: string): string {
  const enregistree = PHRASES_OUTILS[nom];
  if (enregistree !== undefined) return enregistree;
  if (nom.startsWith(PREFIXE_NOM_OUTIL_MCP)) return PHRASE_OUTIL_MCP;
  // ⚠️ L'outil unique d'un serveur en « agent dédié » ne tombe pas non plus sur
  // `PHRASE_OUTIL_INCONNU` : sinon le bloc <outils> annoncerait « description pas
  // encore enregistrée » pour un outil parfaitement décrit.
  if (nom.startsWith(PREFIXE_AGENT_MCP)) return PHRASE_AGENT_MCP;
  return PHRASE_OUTIL_INCONNU;
}

/** Rôle du prompt : le léger converse, le lourd exécute. */
export type RolePromptSysteme = "light" | "heavy";

export interface CompositionPromptSysteme {
  /** Nom AFFICHÉ du bot (registre). Vide ⇒ aucun bloc d'identité (jamais inventé). */
  readonly nom?: string;
  /** Texte de personnalité (`prompts.personnalite`). Vide ⇒ aucun bloc. */
  readonly personnalite?: string;
  /** Prompt système du rôle (`prompts.light` / `prompts.heavy`). */
  readonly prompt: string;
  /**
   * Allowlist FINALE du bot. `undefined` ⇒ aucun bloc d'outils : un appelant qui
   * ne connaît pas la politique n'annonce RIEN plutôt que d'inventer une liste.
   */
  readonly outils?: readonly string[];
  readonly role?: RolePromptSysteme;
}

/** Compacte un texte pour comparer des contenus (retours à la ligne, casse). */
function normaliser(texte: string): string {
  return texte.replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * La personnalité est-elle DÉJÀ dans le prompt système ?
 *
 * ⚠️ Cas réel : une configuration ENREGISTRÉE avant la séparation contient
 * encore le paragraphe de personnalité dans `prompts.light`. On ne le duplique
 * pas (le prompt composé ne doit pas dire deux fois la même chose) — et le
 * démarrage le SIGNALE (`avertirSiPromptsASurveiller`), jamais de réécriture
 * silencieuse du texte de l'utilisateur.
 */
export function personnaliteDejaDansPrompt(prompt: string, personnalite: string): boolean {
  const a = normaliser(personnalite);
  if (a === "") return false;
  return normaliser(prompt).includes(a);
}

/** Bloc d'identité : le nom du bot, UNE seule source. */
export function blocIdentite(nom: string | undefined): string {
  const valeur = (nom ?? "").trim();
  if (valeur === "") return "";
  return [`<${IDENTITY_TAG}>`, `Ton nom est ${valeur}.`, `</${IDENTITY_TAG}>`].join("\n");
}

/** Bloc de personnalité (vide ⇒ aucun bloc, jamais un bloc vide). */
export function blocPersonnalite(personnalite: string | undefined): string {
  const texte = (personnalite ?? "").trim();
  if (texte === "") return "";
  return [`<${PERSONALITY_TAG}>`, texte, `</${PERSONALITY_TAG}>`].join("\n");
}

/**
 * Bloc d'outils GÉNÉRÉ depuis une allowlist.
 *
 * ⚠️ Liste VIDE : on le DIT franchement (un prompt muet laisserait le modèle
 * inventer des capacités). Le bloc est identique dans sa forme quel que soit le
 * bot — seul son CONTENU suit l'allowlist.
 */
export function blocOutils(outils: readonly string[]): string {
  if (outils.length === 0) {
    return [
      `<${TOOLS_TAG}>`,
      "Aucun outil n'est ouvert pour ce bot : tu ne peux ni lire, ni exécuter, ni envoyer quoi que ce soit. Dis-le franchement si on te demande une action.",
      `</${TOOLS_TAG}>`,
    ].join("\n");
  }
  const lignes = [
    `<${TOOLS_TAG}>`,
    "Outils disponibles à ce tour (liste générée depuis les capacités réelles du bot) :",
    ...outils.map((nom) => `- \`${nom}\` — ${phraseOutil(nom)}`),
    "⚠️ N'annonce jamais un outil absent de cette liste.",
    `</${TOOLS_TAG}>`,
  ];
  return lignes.join("\n");
}

/**
 * Compose le prompt système d'un tour.
 *
 * Blocs NON VIDES joints par une ligne vide, dans l'ordre identité →
 * personnalité → prompt système → outils.
 *
 * ⚠️ CORRECTION 2026-11-20 : la personnalité est composée pour les DEUX rôles.
 * L'exclusion du rôle lourd avait un sens tant que le worker n'exécutait que des
 * délégations techniques ; un RUN PLANIFIÉ, lui, est un run DU BOT (son nom, sa
 * personnalité, ses consignes, sa mémoire). Sans ce bloc, `grolaf` exécutait sa
 * tâche sans savoir qui il était. Le prompt lourd livré n'est pas réécrit : c'est
 * l'assemblage qui ajoute le bloc.
 */
export function composerPromptSysteme(options: CompositionPromptSysteme): string {
  const blocs: string[] = [];
  const identite = blocIdentite(options.nom);
  if (identite !== "") blocs.push(identite);

  const personnalite = (options.personnalite ?? "").trim();
  const prompt = options.prompt ?? "";
  if (
    personnalite !== "" &&
    !personnaliteDejaDansPrompt(prompt, personnalite)
  ) {
    const bloc = blocPersonnalite(personnalite);
    if (bloc !== "") blocs.push(bloc);
  }

  const promptTexte = prompt.trim();
  if (promptTexte !== "") blocs.push(promptTexte);

  if (options.outils !== undefined) blocs.push(blocOutils(options.outils));

  return blocs.join("\n\n");
}
