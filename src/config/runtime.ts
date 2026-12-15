/**
 * Runtime de configuration (Lot 11).
 *
 * Combine **store commun** + **overlay du bot actif** + **environnement** +
 * **défauts du code** selon la précédence
 * `défauts < store commun < overlay du bot < env`. L'environnement ne participe
 * que s'il est explicitement défini ET non vide ; dans ce cas le champ est
 * **verrouillé** (`origin: "env"`) et un `PUT` le visant est refusé
 * (`locked_by_env`).
 *
 * ⚠️ MULTI-BOT (lot 35b) : le merge vit ICI et NULLE PART ailleurs. Tous les
 * appelants (225 références, 27 fichiers) passent par `get()` : il n'existe
 * aucun autre chemin de lecture de la configuration. Un appelant qui lirait le
 * store commun directement verrait une valeur FAUSSE (sans l'overlay du bot).
 *
 * Expose `get()` / `update(patch, options)` / `subscribe()`, le **pont des clés**
 * vers `process.env` (pour que le SDK résolve `$YUKI_LLM_*_API_KEY`) et les
 * valeurs à masquer pour le logger.
 *
 * Aucun import SDK/typebox.
 */

import {
  catalogueDepuisModelsJson,
  cheminCleFournisseur,
  defautsInstance,
  ecartsCatalogue,
  ENV_HISTORIQUES,
  ENV_HISTORIQUES_ALIAS,
  idCleFournisseur,
  lireFournisseurs,
  lireModeles,
  modeleParId,
  nomEnvCleFournisseur,
  ROLES_HERITES,
} from "../llm/catalogue.js";
import { planifierExecution } from "../llm/execution.js";
import { readFileSync } from "node:fs";

import { EnvError, type Env, readConfigEnvOverrides } from "./env.js";
import { BOT_ID_DEFAUT, ConfigOverlayStore } from "./overlay.js";
import { resolveConfigOverlayPath } from "./paths.js";
import {
  CONFIG_PATHS,
  CONFIG_SCHEMA,
  VARIABLES_ENV_RETIREES,
  VARIABLES_ENV_SUPPRIMEES,
  descriptorOf,
  remplacementCleRetiree,
  envNameOf,
  isSecretPath,
  validateField,
  type ApplyKind,
  type FieldDescriptor,
  type FieldScope,
  type Origin,
} from "./schema.js";
import { ConfigStore } from "./store.js";

export type { ApplyKind, Origin } from "./schema.js";

/** Erreur d'un champ (message exploitable par l'UI, en français). */
export interface FieldError {
  path: string;
  code: string;
  message: string;
}

export class ConfigValidationError extends Error {
  override readonly name = "ConfigValidationError";
  constructor(readonly fields: FieldError[]) {
    super("Configuration invalide");
  }
}

export class LockedByEnvError extends Error {
  override readonly name = "LockedByEnvError";
  constructor(readonly locked: Array<{ path: string; variable: string }>) {
    super("Champ verrouillé par l'environnement");
  }
}

/**
 * Code de refus CROISÉ entre les deux écrans (lot 35b, sous-lot 1b-3).
 *  - `bot_scoped_field` : une clé `bot` présentée à `PUT /api/config` ;
 *  - `instance_scoped_field` : une clé `instance` présentée à
 *    `PUT /api/bots/<id>/config`.
 */
export type ConfigScopeRefusal = "bot_scoped_field" | "instance_scoped_field";

/**
 * REFUS CROISÉ : le champ existe, mais il n'appartient pas à la portée de
 * l'écran qui l'écrit. ⚠️ Ce n'est PAS une erreur de validation : toutes les
 * clés fautives sont réunies dans `fields`, comme `ConfigValidationError`, pour
 * que l'interface puisse les désigner une par une.
 */
export class ScopedFieldError extends Error {
  override readonly name = "ScopedFieldError";
  constructor(
    readonly code: ConfigScopeRefusal,
    readonly fields: FieldError[],
  ) {
    super(
      code === "bot_scoped_field"
        ? "Réglage propre à un bot : il se règle sur la page du bot, pas sur celle de l'instance."
        : "Réglage d'instance : il se règle sur la page de l'instance, pas par bot.",
    );
  }
}

/** Provenance d'une valeur REPRISE d'un fichier d'amorçage (jamais enregistrée). */
export type ProvenanceEffective = "fichier-bot" | "fichier-instance";

/** Feuille « valeur » (non secrète). */
export interface ValueFieldSnapshot {
  value: string | number;
  /**
   * PORTÉE du réglage (lot 35b) : l'interface en a besoin pour envoyer chaque
   * clé à la BONNE route (`/api/config` pour `instance`/`mixte`,
   * `/api/bots/<id>/config` pour `bot`). Sans elle, la page ne pourrait pas
   * découper son patch en deux écritures.
   */
  scope: FieldScope;
  /**
   * Valeur par DÉFAUT réellement appliquée si aucune surcharge n'était
   * enregistrée : pour `prompts.personnalite` / `prompts.light` / `prompts.heavy`, c'est le CONTENU DU
   * FICHIER LIVRÉ (jamais `""` quand le fichier existe).
   *
   * ⚠️ Sans elle, l'UI ne pouvait deviner le défaut que par un miroir codé en
   * dur où les prompts valaient `""` : « Réinitialiser au défaut » vidait donc
   * la zone de texte au lieu de restaurer le prompt livré.
   */
  default: string | number;
  origin: Origin;
  apply: ApplyKind;
  lockedByEnv?: string;
  /**
   * ⚠️ PROVENANCE EFFECTIVE (lecture seule) : présent UNIQUEMENT quand `value`
   * n'est pas une valeur enregistrée mais une REPRISE de fichier d'amorçage
   * (`fichier-bot` / `fichier-instance`). L'interface dit alors d'où vient le
   * texte affiché au lieu de le présenter comme « valeur par défaut » — c'est
   * ce libellé faux qui a fait croire à une disparition de personnalité.
   */
  provenance?: ProvenanceEffective;
  /** Chemin du fichier repris (avec `provenance`). */
  fichier?: string;
}

/** Feuille « secret » : JAMAIS de valeur complète (uniquement un masque). */
export interface SecretFieldSnapshot {
  configured: boolean;
  source: Origin;
  masked: string | null;
  /** Portée du réglage (voir `ValueFieldSnapshot.scope`). */
  scope: FieldScope;
  lockedByEnv?: string;
}

export type ConfigFieldSnapshot = ValueFieldSnapshot | SecretFieldSnapshot;

export interface ConfigSnapshot {
  fields: Record<string, ConfigFieldSnapshot>;
  status: { lightKey: boolean; heavyKey: boolean; ready: boolean };
}

export interface ConfigChange {
  path: string;
  secret: boolean;
  /** Ancienne valeur (masquée si secrète), ou `null` si absente. */
  from: string | null;
  /** Nouvelle valeur (masquée si secrète), ou `null` si effacée. */
  to: string | null;
}

export interface ConfigUpdateResult {
  fields: Record<string, ConfigFieldSnapshot>;
  status: { lightKey: boolean; heavyKey: boolean; ready: boolean };
  applied: { hot: string[]; restart: string[] };
  /** Détail pour le journal d'audit (jamais la valeur brute d'un secret). */
  changes: ConfigChange[];
}

/**
 * Valeurs de l'enum `off|on` (aucun booléen dans `FieldType`). Une clé `mixte`
 * de fusion `et` est TOUJOURS un enum `off|on` (vérifié par un test de verrou) :
 * la conjonction s'exprime donc sans conversion.
 */
const ACTIF = "on";
const INACTIF = "off";

export interface ConfigRuntimeOptions {
  env: Env;
  /** Store commun injectable (tests). Défaut : chemin résolu depuis `env`. */
  store?: ConfigStore;
  /**
   * Overlay du bot actif, injectable (tests). Défaut :
   * `<state>/bots/<botId>/config.overlay.json` (`resolveConfigOverlayPath`).
   */
  overlay?: ConfigOverlayStore;
  /** Identifiant du bot ACTIF (défaut `BOT_ID_DEFAUT`, soit `yuki`). */
  botId?: string;
  /** Environnement source (tests). Défaut : `process.env`. */
  processEnv?: NodeJS.ProcessEnv;
  /**
   * Défauts des prompts (contenu des fichiers livrés).
   *
   * ⚠️ `personnalite` est OPTIONNEL : quand l'appelant fournit `promptDefaults`
   * sans elle, la personnalité par défaut est la chaîne VIDE (aucun bloc) plutôt
   * que le fichier livré — c'est ce qui garde les bancs de test indépendants du
   * contenu de `config/pi/`. Quand `promptDefaults` est omis, les trois sont lus
   * depuis les fichiers livrés.
   */
  promptDefaults?: { light: string; heavy: string; personnalite?: string };
}

/**
 * Portée d'ÉCRITURE d'un patch (lot 35b).
 *  - `"auto"` (défaut) : `scope: "bot"`/`"mixte"` → overlay du bot actif ;
 *    `scope: "instance"` → store commun. C'est la portée par DÉFAUT : elle ne
 *    change rien de visible (mêmes valeurs effectives qu'avant le lot).
 *  - `"instance"` : store commun, quelle que soit la portée du champ (réglage
 *    d'instance, écrit par l'écran d'instance ; c'est aussi le SEUL moyen
 *    d'écrire le côté « instance » d'une clé `mixte`).
 *  - `"bot"` : overlay du bot actif pour les clés `bot`/`mixte` ; une clé
 *    `instance` n'a AUCUN équivalent par bot et reste donc dans le store commun.
 */
export interface ConfigUpdateOptions {
  portee?: "auto" | "instance" | "bot";
  /**
   * PORTÉE INTERDITE : refuse toute clé de cette portée. C'est le REFUS CROISÉ
   * entre les deux écrans (lot 35b, sous-lot 1b-3) :
   *  - `PUT /api/config` (écran d'INSTANCE) passe `refuser: "bot"` ⇒ une clé
   *    `bot` est refusée (`bot_scoped_field`) ;
   *  - `PUT /api/bots/<id>/config` (écran d'un BOT) passe
   *    `refuser: "instance"` ⇒ une clé `instance` est refusée
   *    (`instance_scoped_field`).
   * ⚠️ Une clé `mixte` n'est JAMAIS refusée : elle a un côté sur chaque écran,
   * et c'est `portee` qui décide lequel est écrit.
   */
  refuser?: "bot" | "instance";
}

/**
 * CIBLE d'écriture/lecture : l'overlay d'UN bot.
 *
 * ⚠️ Le bot ACTIF est le seul dont les valeurs sont tenues en mémoire
 * (`overlayValues`) et rediffusées aux abonnés ; l'overlay d'un autre bot est
 * lu et écrit sur disque à la demande, sans toucher à l'état du bot actif.
 */
interface CibleBot {
  readonly botId: string;
  readonly actif: boolean;
  readonly values: Record<string, string | number>;
  readonly store: ConfigOverlayStore;
}

/** Masque une valeur secrète : 4 derniers caractères précédés de `••••`. */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

function readTextFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** Runtime de configuration : point d'accès unique aux valeurs effectives. */
export class ConfigRuntime {
  private readonly store: ConfigStore;
  /** Overlay du BOT ACTIF (second store, jamais imbriqué dans `config.json`). */
  private readonly overlay: ConfigOverlayStore;
  /** Identifiant du bot actif dont l'overlay est appliqué. */
  readonly botId: string;
  /**
   * Volume `state` : racine des overlays PAR BOT
   * (`<state>/bots/<id>/config.overlay.json`). Sert à atteindre l'overlay d'un
   * bot NON actif depuis les routes `/api/bots/<id>/config`.
   */
  private readonly stateDir: string;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly defaults: Record<string, string | number> = {};
  /** Surccharges d'environnement validées (chemin → valeur). */
  private readonly envValues: Record<string, string | number> = {};
  /** Valeurs du store COMMUN validées (sparse) — portée « instance ». */
  private values: Record<string, string | number> = {};
  /** Valeurs de l'OVERLAY du bot actif validées (sparse). */
  private overlayValues: Record<string, string | number> = {};
  private readonly listeners = new Set<() => void>();

  /** Replis rencontrés au chargement (journalisés après création du logger). */
  readonly warnings: string[] = [];

  constructor(options: ConfigRuntimeOptions) {
    this.store = options.store ?? new ConfigStore(options.env.configStorePath);
    this.botId = options.botId ?? BOT_ID_DEFAUT;
    this.stateDir = options.env.mountPoints.state;
    this.overlay =
      options.overlay ??
      new ConfigOverlayStore(
        resolveConfigOverlayPath(options.env.mountPoints.state, this.botId),
      );
    this.processEnv = options.processEnv ?? process.env;

    // Défauts du code + affinage des prompts depuis les fichiers livrés.
    for (const [path, descriptor] of Object.entries(CONFIG_SCHEMA)) {
      this.defaults[path] = descriptor.default;
    }
    const defaults = options.promptDefaults;
    const light = defaults?.light ?? readTextFile(options.env.piSystemPromptPath);
    const heavy = defaults?.heavy ?? readTextFile(options.env.piHeavySystemPromptPath);
    // ⚠️ PERSONNALITÉ : même règle que les prompts (le fichier livré fait le
    // défaut), avec une nuance VOULUE — un `promptDefaults` fourni sans
    // `personnalite` signifie « pas de personnalité » (`""`), jamais « lis le
    // fichier » : les bancs de test fixent leurs trois textes.
    const personnalite =
      defaults !== undefined
        ? (defaults.personnalite ?? "")
        : readTextFile(options.env.piPersonnalitePath);
    if (light.length > 0) this.defaults["prompts.light"] = light;
    if (heavy.length > 0) this.defaults["prompts.heavy"] = heavy;
    if (personnalite.length > 0) this.defaults["prompts.personnalite"] = personnalite;

    // Surcharges d'environnement (validées strictement : erreur explicite).
    // ⚠️ Les variables RETIRÉES au lot 35b n'agissent plus : on le DIT (une
    // variable d'environnement qui n'agit pas doit être annoncée, jamais
    // supprimée en silence).
    for (const [variable, path] of Object.entries(VARIABLES_ENV_RETIREES)) {
      const raw = this.processEnv[variable];
      if (typeof raw !== "string" || raw.trim() === "") continue;
      this.warnings.push(
        `variable d'environnement RETIRÉE (lot 35b, sans effet) : ${variable} ` +
          `— réglez « ${path} » depuis la page /config (ou l'overlay du bot) : ` +
          "une clé de bot ne peut pas être fixée par l'environnement.",
      );
    }
    // ⚠️ Les variables dont la CLÉ a été SUPPRIMÉE du schéma (plafond de bots) :
    // elles ne surchargent plus RIEN — on le dit, sans lever.
    for (const variable of Object.keys(VARIABLES_ENV_SUPPRIMEES)) {
      const raw = this.processEnv[variable];
      if (typeof raw !== "string" || raw.trim() === "") continue;
      this.warnings.push(
        `variable d'environnement SANS EFFET (réglage supprimé) : ${variable} ` +
          "— ignorée : il n'y a plus de plafond, tous les bots marqués actifs démarrent.",
      );
    }
    const rawEnv = readConfigEnvOverrides(this.processEnv);
    for (const [path, raw] of Object.entries(rawEnv)) {
      const result = validateField(path, raw);
      if (!result.ok) {
        const variable = envNameOf(path) ?? path;
        throw new EnvError(`Variable ${variable} invalide : ${result.message}`);
      }
      this.envValues[path] = result.value;
    }

    // Valeurs stockées (validées ; les valeurs invalides sont ignorées).
    const loaded = this.store.load();
    if (loaded.source === "invalid") {
      this.warnings.push(
        `store de configuration illisible (${loaded.error ?? "inconnu"}) — défauts utilisés, fichier conservé`,
      );
    }
    for (const [path, raw] of Object.entries(loaded.values)) {
      const descriptor = descriptorOf(path);
      if (!descriptor) {
        // ⚠️ Une clé SUPPRIMÉE du schéma est ignorée, jamais un échec de
        // démarrage — mais elle est DITE avec son remplacement (un réglage qui
        // n'agit plus en silence est le pire des deux mondes).
        const remplacement = remplacementCleRetiree(path);
        this.warnings.push(
          remplacement === undefined
            ? `champ de configuration inconnu ignoré : ${path}`
            : `réglage SUPPRIMÉ ignoré : ${path} — ${remplacement}`,
        );
        continue;
      }
      const result = validateField(path, raw);
      if (!result.ok) {
        this.warnings.push(`valeur stockée invalide pour ${path} (${result.message})`);
        continue;
      }
      this.values[path] = result.value;
    }

    // Overlay du BOT ACTIF (validé ; une entrée invalide est ignorée et DITE).
    // ⚠️ Un fichier d'overlay est CONSERVÉ tel quel quand il est illisible : un
    // refus de lecture (EACCES) ne doit jamais effacer la configuration du bot.
    const overlaid = this.overlay.load();
    if (overlaid.source === "invalid") {
      this.warnings.push(
        `overlay de configuration du bot « ${this.botId} » illisible ` +
          `(${overlaid.error ?? "inconnu"}) — aucune surcharge appliquée, fichier conservé`,
      );
    }
    for (const [path, raw] of Object.entries(overlaid.values)) {
      const descriptor = descriptorOf(path);
      if (!descriptor) {
        const remplacement = remplacementCleRetiree(path);
        this.warnings.push(
          remplacement === undefined
            ? `champ d'overlay inconnu ignoré : ${path}`
            : `réglage d'overlay SUPPRIMÉ ignoré : ${path} — ${remplacement}`,
        );
        continue;
      }
      if (descriptor.scope === "instance") {
        this.warnings.push(
          `champ d'INSTANCE présent dans l'overlay du bot « ${this.botId} » ignoré : ${path}` +
            " (un réglage d'instance se règle dans le store commun, pas par bot)",
        );
        continue;
      }
      const result = validateField(path, raw);
      if (!result.ok) {
        this.warnings.push(
          `valeur d'overlay invalide pour ${path} (${result.message})`,
        );
        continue;
      }
      this.overlayValues[path] = result.value;
    }
  }

  /** Chemin du fichier d'overlay du bot actif (journaux, diagnostic, tests). */
  get overlayPath(): string {
    return this.overlay.path;
  }

  /**
   * RELIT le store commun et l'overlay du bot depuis le DISQUE.
   *
   * ⚠️ POURQUOI (bug « plateforme activée, bot absent », 2026-11-14) : les routes
   * écrivent l'overlay d'un bot AUTRE que celui de la pile avec
   * `runtime.updatePour(botId)` — règle « un seul rédacteur par overlay », le cache
   * mémoire de SON runtime n'est donc pas rafraîchi. Une reconnexion à chaud qui
   * lirait ce cache verrait l'ANCIEN interrupteur et l'ANCIENNE URL, donc : rien
   * ne se connecterait, ou la connexion viserait le serveur précédent.
   *
   * Ce n'est qu'une RELECTURE : ni le pont `process.env` (réservé au runtime de
   * la pile), ni les auditeurs ne sont touchés — une écriture, elle, passe par
   * `update()`.
   */
  reload(): void {
    const loaded = this.store.load();
    if (loaded.source !== "invalid") {
      const values: Record<string, string | number> = {};
      for (const [path, raw] of Object.entries(loaded.values)) {
        if (descriptorOf(path) === undefined) continue;
        const result = validateField(path, raw);
        if (!result.ok) continue;
        values[path] = result.value;
      }
      this.values = values;
    }
    const overlaid = this.overlay.load();
    if (overlaid.source === "invalid") return;
    const overlayValues: Record<string, string | number> = {};
    for (const [path, raw] of Object.entries(overlaid.values)) {
      const descriptor = descriptorOf(path);
      if (descriptor === undefined || descriptor.scope === "instance") continue;
      const result = validateField(path, raw);
      if (!result.ok) continue;
      overlayValues[path] = result.value;
    }
    this.overlayValues = overlayValues;
  }

  /**
   * Valeur effective d'un champ — ⚠️ CHEMIN DE LECTURE UNIQUE du produit.
   *
   * Précédence : `env > overlay du bot > store commun > défaut`.
   *
   * Deux portées de fusion :
   *  - `bot` et `mixte`+`surcharge` : l'overlay PRIME, le store commun sert de
   *    valeur de repli (une valeur héritée d'avant le lot reste donc effective) ;
   *  - `mixte`+`et` : **conjonction** (restriction). Le côté EXPLICITEMENT
   *    renseigné doit valoir `on` : instance `off` ⇒ `off` même si le bot est
   *    `on`. Un côté ABSENT n'impose rien (neutre = `on`) — sans quoi une clé
   *    jamais réglée deviendrait `off` par accident, ou activer la voix depuis
   *    `/config` n'aurait plus d'effet (le côté instance restant au défaut).
   *    Les DEUX côtés absents ⇒ défaut du schéma (comportement d'avant le lot).
   */
  get(path: string): string | number {
    return this.effectif(path, this.overlayValues);
  }

  /** Valeur effective d'un champ POUR UN OVERLAY DONNÉ (même fusion, une fois). */
  private effectif(
    path: string,
    overlay: Readonly<Record<string, string | number>>,
  ): string | number {
    if (path in this.envValues) return this.envValues[path] as string | number;
    const descriptor = descriptorOf(path);
    if (!descriptor) return this.valeurCommune(path);
    if (descriptor.scope === "instance") return this.valeurCommune(path);
    if (descriptor.scope === "mixte" && descriptor.mixteMerge === "et") {
      return this.valeurConjonction(path, overlay);
    }
    return this.valeurBot(path, overlay);
  }

  /**
   * Valeur EFFECTIVE d'un champ POUR UN BOT DONNÉ (`get()` lit le bot ACTIF).
   *
   * ⚠️ Sert aux hosts des autres bots : chacun a SES surcharges (`llm.bot.*`),
   * et `get()` ne peut pas les voir. La fusion est la même (`effectif`), seule la
   * source de l'overlay change.
   */
  valeurPour(botId: string, path: string): string | number {
    return this.effectif(path, this.cible(botId).values);
  }

  /**
   * FOURNISSEURS du catalogue (lot A) — portée `instance`, donc store COMMUN.
   *
   * ⚠️ Lecture TOLÉRANTE (`lireFournisseurs`) : un store à moitié écrit ne doit
   * jamais empêcher le démarrage ; l'écriture, elle, est validée strictement.
   */
  fournisseurs() {
    return lireFournisseurs(String(this.valeurCommune("llm.fournisseurs")));
  }

  /**
   * Valeur HISTORIQUE d'une clé RETIRÉE du schéma (migration seulement).
   *
   * ⚠️ Ces clés ne sont plus validées ni servies : elles ne vivent plus dans les
   * valeurs du runtime, seulement dans le FICHIER du store et dans les variables
   * d'environnement historiques (`ENV_HISTORIQUES`). Sans cette lecture, la
   * reprise du catalogue et la reprise des défauts de rôle liraient du vide — et
   * tous les bots perdraient leur modèle à la bascule.
   */
  historique(path: string): string | undefined {
    const brut = this.store.load().values[path];
    if (typeof brut === "string") return brut;
    if (typeof brut === "number") return String(brut);
    for (const variable of [ENV_HISTORIQUES[path], ...(ENV_HISTORIQUES_ALIAS[path] ?? [])]) {
      if (variable === undefined) continue;
      const env = this.processEnv[variable];
      if (typeof env === "string" && env.trim() !== "") return env;
    }
    return undefined;
  }

  /** MODÈLES du catalogue (lot A), même portée et même tolérance de lecture. */
  modeles() {
    return lireModeles(String(this.valeurCommune("llm.modeles")));
  }

  getString(path: string): string {
    return String(this.get(path));
  }

  getNumber(path: string): number {
    const value = this.get(path);
    return typeof value === "number" ? value : Number.parseInt(String(value), 10);
  }

  /** Origine effective d'un champ (l'overlay du bot compte comme « store »). */
  originOf(path: string): Origin {
    return this.origine(path, this.overlayValues);
  }

  private origine(
    path: string,
    overlay: Readonly<Record<string, string | number>>,
  ): Origin {
    if (path in this.envValues) return "env";
    const descriptor = descriptorOf(path);
    if (descriptor?.scope === "instance") {
      return path in this.values ? "store" : "default";
    }
    // ⚠️ Une clé `sansRepliCommun` ne lit JAMAIS le store commun : l'y trouver ne
    // change pas sa valeur (défaut), donc son origine n'est pas « store ».
    if (descriptor?.scope === "bot" && descriptor.sansRepliCommun === true) {
      return path in overlay ? "store" : "default";
    }
    if (path in overlay || path in this.values) return "store";
    return "default";
  }

  /** Valeur du store COMMUN (côté « instance »), sans overlay ni env. */
  private valeurCommune(path: string): string | number {
    if (path in this.values) return this.values[path] as string | number;
    return this.defaults[path] ?? "";
  }

  /**
   * Valeur d'une clé de BOT : overlay d'abord, store commun en repli — SAUF pour
   * les clés `sansRepliCommun` (règle « pas de cohabitation »).
   *
   * ⚠️ DÉFAUT CORRIGÉ (capture utilisateur du 2026-12-15) : `chat.discord.enabled`
   * (interrupteur PROPRE À UN BOT) retombait sur la valeur du store commun
   * `config.json` — la source GLOBALE d'avant les interrupteurs par bot. Un bot qui
   * n'avait rien activé héritait donc d'un « on » global et l'interface annonçait
   * « Discord est ACTIVÉ mais aucun jeton n'est enregistré ». Deux sources pour un
   * même réglage : l'ancienne est RETIRÉE (défaut du schéma), jamais conservée.
   */
  private valeurBot(
    path: string,
    overlay: Readonly<Record<string, string | number>>,
  ): string | number {
    if (path in overlay) return overlay[path] as string | number;
    const descriptor = descriptorOf(path);
    if (descriptor?.scope === "bot" && descriptor.sansRepliCommun === true) {
      return this.defaults[path] ?? "";
    }
    return this.valeurCommune(path);
  }

  /** Valeur d'une clé `mixte` + `mixteMerge: "et"` : CONJONCTION des deux côtés. */
  private valeurConjonction(
    path: string,
    overlay: Readonly<Record<string, string | number>>,
  ): string | number {
    const commun = path in this.values ? this.values[path] : undefined;
    const bot = path in overlay ? overlay[path] : undefined;
    if (commun === undefined && bot === undefined) return this.valeurCommune(path);
    const estActif = (valeur: string | number) => valeur === ACTIF;
    const instanceActive = commun === undefined ? true : estActif(commun);
    const botActif = bot === undefined ? true : estActif(bot);
    return instanceActive && botActif ? ACTIF : INACTIF;
  }

  isLockedByEnv(path: string): boolean {
    return path in this.envValues;
  }

  /** Valeurs secrètes effectives (pour la redaction du logger). */
  secretValues(): string[] {
    const out: string[] = [];
    // ⚠️ Clés des FOURNISSEURS du catalogue : sans elles ici, une clé saisie
    // dans `/config` pourrait atterrir en clair dans un journal (audit, erreur
    // de fournisseur).
    const dynamiques = this.fournisseurs().map((fournisseur) =>
      cheminCleFournisseur(fournisseur.id),
    );
    for (const path of [...CONFIG_PATHS, ...dynamiques]) {
      if (!isSecretPath(path)) continue;
      const value = this.get(path);
      if (typeof value === "string" && value.trim().length >= 6) out.push(value.trim());
    }
    return out;
  }

  /** Reflète les clés effectives dans `process.env` (références `$VAR` du SDK). */
  private readonly bridgedProviders = new Set<string>();

  bridgeSecrets(): void {
    for (const name of this.bridgedProviders) delete this.processEnv[name];
    this.bridgedProviders.clear();
    // ⚠️ FOURNISSEURS DU CATALOGUE : c'est CETTE variable que `models.json`
    // référence (`$YUKI_LLM_FOURNISSEUR_<ID>_API_KEY`). Une variable
    // d'environnement est la SEULE forme sous laquelle une clé peut être utilisée
    // sans jamais être écrite dans un fichier dérivé.
    for (const fournisseur of this.fournisseurs()) {
      const value = this.getString(cheminCleFournisseur(fournisseur.id));
      if (!value) continue;
      const name = nomEnvCleFournisseur(fournisseur.id);
      this.processEnv[name] = value;
      this.bridgedProviders.add(name);
    }
    for (const path of CONFIG_PATHS) {
      const descriptor = descriptorOf(path);
      if (!descriptor?.secret || !descriptor.env) continue;
      if (path in this.envValues) continue; // fournie par l'environnement réel
      const value = this.getString(path).trim();
      if (value.length > 0) {
        this.processEnv[descriptor.env] = value;
      } else {
        delete this.processEnv[descriptor.env];
      }
    }
  }

  /**
   * Le store ne contient-il aucune valeur saisie ?
   *
   * ⚠️ On ne regarde QUE le store COMMUN : ce prédicat sert à l'import unique de
   * `models.json` (réglages d'INSTANCE). Un overlay de bot, même rempli, ne doit
   * pas empêcher cet import-là.
   */
  isStoreEmpty(): boolean {
    return Object.keys(this.values).length === 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Un abonné défaillant ne doit pas casser une écriture.
      }
    }
  }

  /** Instantané exposé par `GET /api/config` (aucune clé en clair). */
  snapshot(): ConfigSnapshot {
    return this.instantane(this.overlayValues);
  }

  /**
   * Instantané des valeurs effectives POUR UN BOT DONNÉ
   * (`GET /api/bots/<id>/config`). Même fusion que `get()`, mais l'overlay lu
   * est celui du bot demandé — le bot ACTIF passe par l'état en mémoire.
   */
  snapshotPour(botId: string): ConfigSnapshot {
    return this.instantane(this.cible(botId).values);
  }

  /** Cible d'écriture/lecture de l'overlay d'un bot (`actif` ou non). */
  private cible(botId: string): CibleBot {
    if (botId === this.botId) {
      return {
        botId,
        actif: true,
        values: this.overlayValues,
        store: this.overlay,
      };
    }
    const store = new ConfigOverlayStore(
      resolveConfigOverlayPath(this.stateDir, botId),
    );
    return { botId, actif: false, values: this.lireOverlay(store), store };
  }

  /**
   * Lit et VALIDE l'overlay d'un bot NON actif. Même tolérance que le
   * démarrage : une entrée inconnue, d'instance ou invalide est IGNORÉE (le
   * fichier n'est jamais réécrit ici) — la lecture ne doit jamais échouer.
   */
  private lireOverlay(
    store: ConfigOverlayStore,
  ): Record<string, string | number> {
    const values: Record<string, string | number> = {};
    const loaded = store.load();
    if (loaded.source !== "file") return values;
    for (const [path, raw] of Object.entries(loaded.values)) {
      const descriptor = descriptorOf(path);
      if (!descriptor || descriptor.scope === "instance") continue;
      const result = validateField(path, raw);
      if (!result.ok) continue;
      values[path] = result.value;
    }
    return values;
  }

  private instantane(
    overlay: Readonly<Record<string, string | number>>,
  ): ConfigSnapshot {
    const fields: Record<string, ConfigFieldSnapshot> = {};
    // ⚠️ Les clés des FOURNISSEURS du catalogue sont exposées comme des champs
    // SECRETS ordinaires (`configured` + `masked`, jamais la valeur) : l'interface a
    // besoin de savoir qu'une clé existe pour proposer « Remplacer » / « Effacer »,
    // et n'a jamais le droit de la relire en clair.
    const clesFournisseurs = this.fournisseurs().map((fournisseur) =>
      cheminCleFournisseur(fournisseur.id),
    );
    for (const path of [...CONFIG_PATHS, ...clesFournisseurs]) {
      const descriptor = descriptorOf(path) as FieldDescriptor;
      const origin = this.origine(path, overlay);
      const lockedByEnv = this.isLockedByEnv(path) ? envNameOf(path) : undefined;
      if (descriptor.secret) {
        const value = String(this.effectif(path, overlay)).trim();
        fields[path] = {
          configured: value.length > 0,
          source: origin,
          masked: value.length > 0 ? maskSecret(value) : null,
          scope: descriptor.scope,
          ...(lockedByEnv ? { lockedByEnv } : {}),
        };
      } else {
        fields[path] = {
          value: this.effectif(path, overlay),
          default: this.defaults[path] ?? "",
          origin,
          apply: descriptor.apply,
          scope: descriptor.scope,
          ...(lockedByEnv ? { lockedByEnv } : {}),
        };
      }
    }
    // ⚠️ « Clé présente » se déduit du MODÈLE RÉSOLU de chaque rôle : le
    // fournisseur vient du catalogue, plus d'un rôle codé en dur. Un rôle en
    // dégradé (aucun modèle) n'a pas de clé — l'interface le dit déjà par
    // ailleurs (« modèle introuvable »).
    const plan = planifierExecution({
      fournisseurs: this.fournisseurs(),
      modeles: this.modeles(),
      defauts: defautsInstance(this),
      bot: {
        light: String(this.effectif("llm.bot.light", overlay)),
        heavy: String(this.effectif("llm.bot.heavy", overlay)),
        vision: String(this.effectif("llm.bot.vision", overlay)),
      },
    });
    const cleConfiguree = (role: "light" | "heavy"): boolean => {
      const fournisseur = plan.roles[role].fournisseur;
      if (fournisseur === undefined) return false;
      const chemin = cheminCleFournisseur(fournisseur.id);
      return Boolean((fields[chemin] as SecretFieldSnapshot | undefined)?.configured);
    };
    const lightKey = cleConfiguree("light");
    const heavyKey = cleConfiguree("heavy");
    return { fields, status: { lightKey, heavyKey, ready: lightKey } };
  }

  /**
   * Applique un patch PARTIEL fusionnant.
   *  - champ omis = conserver ;
   *  - chaîne non vide = remplacer ;
   *  - `null` = effacer (retour au défaut) ;
   *  - chaîne vide/espaces = erreur de validation.
   *
   * ⚠️ MULTI-BOT (lot 35b) : l'écriture est AIGUILLÉE par la portée du champ
   * (`options.portee`, défaut `"auto"`). Une clé `bot`/`mixte` va dans l'overlay
   * du bot ACTIF ; une clé `instance` va dans le store COMMUN. Aucune clé n'est
   * jamais écrite dans les deux à la fois, et `config.json` ne reçoit jamais une
   * clé de bot.
   *
   * ⚠️ `null` sur une clé écrite en overlay efface AUSSI la même clé du store
   * commun quand elle y traînait (valeur héritée d'avant le lot, ou côté
   * « instance » d'une clé mixte) : « Réinitialiser au défaut » doit rendre le
   * DÉFAUT, pas la valeur stockée d'à côté.
   */
  update(
    patch: Record<string, unknown>,
    options: ConfigUpdateOptions = {},
  ): ConfigUpdateResult {
    return this.ecrire(patch, options, this.cible(this.botId));
  }

  /**
   * Applique un patch aux réglages d'un BOT DONNÉ (`PUT /api/bots/<id>/config`).
   * Même fusion et même écriture que `update()`, mais l'overlay visé est celui
   * du bot demandé (écrit sur disque s'il n'est pas le bot actif).
   */
  updatePour(
    botId: string,
    patch: Record<string, unknown>,
    options: ConfigUpdateOptions = {},
  ): ConfigUpdateResult {
    return this.ecrire(patch, options, this.cible(botId));
  }

  private ecrire(
    patch: Record<string, unknown>,
    options: ConfigUpdateOptions,
    cible: CibleBot,
  ): ConfigUpdateResult {
    const portee = options.portee ?? "auto";
    const locked: Array<{ path: string; variable: string }> = [];
    const errors: FieldError[] = [];
    const scoped: FieldError[] = [];
    const changes: ConfigChange[] = [];
    const nextCommon: Record<string, string | number> = { ...this.values };
    const nextOverlay: Record<string, string | number> = { ...cible.values };

    for (const [path, raw] of Object.entries(patch)) {
      const descriptor = descriptorOf(path);
      if (!descriptor) {
        errors.push({
          path,
          code: "unknown_field",
          message: `Champ inconnu : ${path}.`,
        });
        continue;
      }
      // REFUS CROISÉ : une clé d'une AUTRE portée que l'écran appelant. Une clé
      // `mixte` n'est jamais refusée (elle a un côté sur chaque écran).
      if (options.refuser !== undefined && descriptor.scope === options.refuser) {
        const code =
          options.refuser === "bot" ? "bot_scoped_field" : "instance_scoped_field";
        scoped.push({
          path,
          code,
          message:
            descriptor.scope === "bot"
              ? `« ${path} » est un réglage propre à un bot : réglez-le sur la page du bot.`
              : `« ${path} » est un réglage d'instance : réglez-le sur la page de l'instance.`,
        });
        continue;
      }
      if (this.isLockedByEnv(path)) {
        locked.push({ path, variable: envNameOf(path) ?? path });
        continue;
      }

      const versOverlay = portee !== "instance" && descriptor.scope !== "instance";
      const magasin = versOverlay ? nextOverlay : nextCommon;
      const before = this.effectif(path, cible.values);

      if (raw === null) {
        let efface = false;
        if (path in magasin) {
          delete magasin[path];
          efface = true;
        }
        if (versOverlay && path in nextCommon) {
          delete nextCommon[path];
          efface = true;
        }
        if (efface) {
          changes.push({
            path,
            secret: Boolean(descriptor.secret),
            from: this.auditValue(descriptor, before),
            to: null,
          });
        }
        continue;
      }

      const result = validateField(path, raw);
      if (!result.ok) {
        errors.push({ path, code: result.code, message: result.message });
        continue;
      }
      if (path in magasin && magasin[path] === result.value) continue;
      magasin[path] = result.value;
      changes.push({
        path,
        secret: Boolean(descriptor.secret),
        from: this.auditValue(descriptor, before),
        to: this.auditValue(descriptor, result.value),
      });
    }

    // Le refus croisé passe AVANT les erreurs de valeur : c'est un problème de
    // ROUTE, pas de contenu (l'utilisateur doit changer d'écran, pas de valeur).
    if (scoped.length > 0) {
      throw new ScopedFieldError(
        options.refuser === "bot" ? "bot_scoped_field" : "instance_scoped_field",
        scoped,
      );
    }
    // ⚠️ SÉLECTIONS DE RÔLE (lot B) : un `modeleId` écrit doit EXISTER dans le
    // catalogue RÉSULTANT. La vérification ne porte que sur les chemins PRÉSENTS
    // DANS LE PATCH — c'est ce qui permet de SUPPRIMER un modèle encore référencé
    // (le rôle passe alors en mode dégradé explicite, signalé à l'interface et au
    // journal) tout en refusant d'ENREGISTRER une référence morte par saisie.
    const modelesApres = lireModeles(String(nextCommon["llm.modeles"] ?? ""));
    for (const [prefixe, magasin] of [
      ["llm.defaut", nextCommon],
      ["llm.bot", nextOverlay],
    ] as const) {
      for (const role of ROLES_HERITES) {
        const path = `${prefixe}.${role}`;
        if (!(path in patch)) continue;
        const valeur = String(magasin[path] ?? "").trim();
        if (valeur === "" || modeleParId(modelesApres, valeur) !== undefined) continue;
        errors.push({
          path,
          code: "modele_inconnu",
          message: `Modèle inconnu du catalogue : « ${valeur} ».`,
        });
      }
    }
    if (locked.length > 0) throw new LockedByEnvError(locked);
    if (errors.length > 0) throw new ConfigValidationError(errors);
    // ⚠️ CATALOGUE (lot A) : deux invariants vérifiés sur le RÉSULTAT, pas sur le
    // patch — c'est le seul moyen d'attraper « on supprime un fournisseur encore
    // utilisé » (le patch ne parle que de `llm.fournisseurs`) et « ce modèle
    // pointe un fournisseur qui n'existe pas » (le patch peut ne toucher que
    // `llm.modeles`). Refus NOMMÉS : le message dit le fournisseur, le nombre de
    // modèles et leurs noms.
    const fournisseursApres = lireFournisseurs(String(nextCommon["llm.fournisseurs"] ?? ""));
    const ecarts = ecartsCatalogue(
      { fournisseurs: lireFournisseurs(String(this.valeurCommune("llm.fournisseurs"))) },
      {
        fournisseurs: fournisseursApres,
        modeles: lireModeles(String(nextCommon["llm.modeles"] ?? "")),
      },
    );
    if (ecarts.length > 0) throw new ConfigValidationError(ecarts.map((ecart) => ({ ...ecart })));
    // Une clé de fournisseur dont le fournisseur a disparu n'a plus de sens :
    // elle est retirée du store (même mécanique que `llm.provider.<id>.apiKey`).
    const fournisseursRestants = new Set(
      fournisseursApres.map((fournisseur) => fournisseur.id),
    );
    for (const [path, valeur] of Object.entries(patch)) {
      const id = idCleFournisseur(path);
      // Une VALEUR pour un fournisseur qui n'existe pas est un refus explicite
      // (l'interface se trompe de route ou de catalogue) ; `null` (effacement)
      // reste toujours accepté, sinon on ne pourrait jamais nettoyer.
      if (id && valeur !== null && !fournisseursRestants.has(id)) {
        throw new ConfigValidationError([
          { path, code: "unknown_provider", message: `Fournisseur inconnu : « ${id} ».` },
        ]);
      }
    }
    for (const path of Object.keys(nextCommon)) {
      const id = idCleFournisseur(path);
      if (id && !fournisseursRestants.has(id)) delete nextCommon[path];
    }
    if (changes.length > 0) {
      // Chaque store n'est réécrit QUE s'il a changé : un patch de clés `bot`
      // ne fait pas clignoter `config.json`, et réciproquement.
      const communChange = !memeContenu(nextCommon, this.values);
      const overlayChange = !memeContenu(nextOverlay, cible.values);
      if (communChange) this.store.write(nextCommon);
      if (overlayChange) cible.store.write(nextOverlay);
      if (communChange) this.values = nextCommon;
      // ⚠️ L'overlay d'un bot NON actif n'entre jamais dans l'état en mémoire :
      // il n'est pas appliqué à cette instance, donc rien à rediffuser.
      if (overlayChange && cible.actif) this.overlayValues = nextOverlay;
      if (communChange || (overlayChange && cible.actif)) {
        this.bridgeSecrets();
        this.emit();
      }
    }

    const applied = {
      hot: changes
        .filter((change) => descriptorOf(change.path)?.apply === "hot")
        .map((change) => change.path),
      restart: changes
        .filter((change) => descriptorOf(change.path)?.apply === "restart")
        .map((change) => change.path),
    };
    // La réponse décrit le bot VISÉ : l'état en mémoire pour le bot actif,
    // l'overlay tout juste écrit pour un autre bot.
    const snapshot = this.instantane(
      cible.actif ? this.overlayValues : nextOverlay,
    );
    return { fields: snapshot.fields, status: snapshot.status, applied, changes };
  }

  /**
   * Import UNIQUE (premier démarrage) : si le store est vide et qu'un
   * `models.json` existe sur le volume, en déduit le CATALOGUE (fournisseurs,
   * modèles, défauts de rôle). N'échoue jamais ; renvoie les champs importés.
   *
   * ⚠️ DEPUIS LE LOT B, l'import vise le CATALOGUE (`llm.fournisseurs` /
   * `llm.modeles` / `llm.defaut.*`) : les réglages par rôle n'existent plus. Le
   * mapping « au mieux » est celui de `catalogueDepuisModelsJson`.
   */
  importLegacyModels(parsed: unknown): string[] {
    if (!this.isStoreEmpty()) return [];
    const catalogue = catalogueDepuisModelsJson(parsed);
    if (catalogue === undefined) return [];
    const next = { ...this.values };
    const imported: string[] = [];
    const poser = (path: string, value: string): void => {
      if (this.isLockedByEnv(path)) return;
      if (path in next) return;
      const result = validateField(path, value);
      if (!result.ok) return;
      next[path] = result.value;
      imported.push(path);
    };
    if (!("llm.fournisseurs" in next)) {
      poser("llm.fournisseurs", JSON.stringify(catalogue.fournisseurs));
    }
    if (!("llm.modeles" in next)) {
      poser("llm.modeles", JSON.stringify(catalogue.modeles));
    }
    // ⚠️ Les défauts APRÈS les listes : ils référencent des identifiants qui
    // viennent d'être repris (la validation croisée les exige connus).
    for (const role of ROLES_HERITES) {
      const modeleId = catalogue.defauts[role];
      if (typeof modeleId === "string" && modeleId !== "") poser(`llm.defaut.${role}`, modeleId);
    }

    if (imported.length === 0) return [];
    this.store.write(next);
    this.values = next;
    this.bridgeSecrets();
    this.emit();
    return imported;
  }

  private auditValue(
    descriptor: FieldDescriptor,
    value: string | number,
  ): string | null {
    const text = typeof value === "number" ? String(value) : value;
    if (descriptor.secret) {
      return text.trim().length > 0 ? maskSecret(text) : null;
    }
    return text.length > 0 ? text : null;
  }
}

/** Deux magasins plats portent-ils EXACTEMENT le même contenu ? */
function memeContenu(
  a: Readonly<Record<string, string | number>>,
  b: Readonly<Record<string, string | number>>,
): boolean {
  const clesA = Object.keys(a);
  if (clesA.length !== Object.keys(b).length) return false;
  return clesA.every((cle) => cle in b && a[cle] === b[cle]);
}

/** Fabrique du runtime de configuration. */
export function createConfigRuntime(options: ConfigRuntimeOptions): ConfigRuntime {
  return new ConfigRuntime(options);
}
