/**
 * CARTE D'ERREUR TYPÉE dans le fil (brique holaf `chaterror`).
 *
 * ⚠️ Ce que ce fichier verrouille :
 *  - la TRADUCTION d'un échec de Yuki vers les codes canoniques de la brique
 *    (`PI_TIMEOUT` → silence du modèle, statut HTTP → erreur serveur, abandon
 *    volontaire → NON réessayable) et le fait qu'un code INCONNU reste inconnu
 *    (jamais assimilé à un échec réessayable) ;
 *  - le MESSAGE RÉEL du serveur prime toujours sur un libellé générique ;
 *  - le bouton « Réessayer » n'est actif que si le tour est AU REPOS, connecté et
 *    l'erreur réessayable — et il le devient à retardement (`refresh`), parce que
 *    la carte est rendue AVANT la trame d'état qui clôt le tour ;
 *  - UNE SEULE carte relance à la fois (une relance rejoue le DERNIER message) ;
 *  - la relance RETIRE la carte et sa bulle, sans jamais emporter le fil ;
 *  - aucun `innerHTML`, aucun style en ligne (CSP `style-src 'self'`), classes
 *    Yuki (aucune classe de la brique, aucun texte d'un autre projet).
 *
 * Le rendu réel (géométrie, couleurs) est mesuré dans le navigateur ; ici on
 * teste la LOGIQUE et l'ARBRE avec un DOM minimal simulé (aucune dépendance).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import HolafChatError from "../../public/ui/vendor/holaf/holaf-chat-error.js";
import {
  ERROR_CARD_CLASS,
  ERROR_CARD_CLASSES,
  ERROR_CODE_MAP,
  ERROR_LABELS,
  canonicalErrorCode,
  createErrorCards,
  describeChatError,
  httpStatusOf,
} from "../../public/ui/error-card.js";

/* ─── DOM minimal (aucune dépendance) : assez pour la carte et son bouton ─── */

class FakeElement {
  className = "";
  textContent = "";
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  disabled = false;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, before: FakeElement): FakeElement {
    const at = this.children.indexOf(before);
    child.parentNode = this;
    if (at < 0) this.children.push(child);
    else this.children.splice(at, 0, child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  /** Déclenche les écouteurs (comme un vrai clic). */
  fire(type: string): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler({ type });
  }

  /** Texte de tout le sous-arbre (les feuilles portent le leur). */
  get flat(): string {
    return this.textContent + this.children.map((child) => child.flat).join("");
  }
}

const fakeDocument = {
  createElement: (tagName: string): FakeElement => new FakeElement(tagName),
};

type Ctx = {
  container: FakeElement;
  cards: ReturnType<typeof createErrorCards>;
  onRetry: ReturnType<typeof vi.fn>;
  enabled: { value: boolean };
};

function setup({ retryable = true } = {}): Ctx {
  const container = new FakeElement("div");
  const onRetry = vi.fn();
  const enabled = { value: retryable };
  // Le module est du JS (`HTMLElement`/`Document` dans sa JSDoc) alors que la lib
  // DOM n'est pas chargée ici : on ne simule que le sous-ensemble réellement
  // utilisé (createElement / appendChild / insertBefore / removeChild / textContent).
  const cards = createErrorCards({
    container,
    doc: fakeDocument,
    canRetry: () => enabled.value,
    onRetry,
  } as unknown as Parameters<typeof createErrorCards>[0]);
  return { container, cards, onRetry, enabled };
}

function buttonOf(card: FakeElement): FakeElement | null {
  return card.children.find((child) => child.className === ERROR_CARD_CLASSES.actions)?.children[0] ??
    null;
}

/* ─── 1. Traduction des codes ─────────────────────────────────────────────── */

describe("codes : un échec de Yuki est TRADUIT, jamais assimilé", () => {
  it("les codes de la façade Pi tombent sur les codes canoniques de la brique", () => {
    expect(canonicalErrorCode({ code: "PI_TIMEOUT" })).toBe("stream_idle");
    expect(canonicalErrorCode({ code: "PI_PROMPT_REJECTED" })).toBe("llm_error");
    expect(canonicalErrorCode({ code: "LLM_UNAVAILABLE" })).toBe("llm_error");
    expect(canonicalErrorCode({ code: "PI_ABORTED" })).toBe("turn_aborted");
    // Chaque code traduit existe bien dans la table du module.
    for (const value of Object.values(ERROR_CODE_MAP)) {
      expect(HolafChatError.ERROR_CODES).toContain(value);
    }
  });

  it("un code INCONNU reste inconnu : ni réessayable, ni fatal, message intact", () => {
    const info = describeChatError({
      code: "session_inconnue",
      message: "Cette conversation n'existe plus.",
    });
    expect(info.code).toBe("unknown");
    expect(info.kind).toBe("unknown");
    expect(info.retryable).toBe(false);
    expect(info.message).toBe("Cette conversation n'existe plus.");
  });

  it("un statut HTTP dans le message est reconnu (titre et statut typés)", () => {
    expect(httpStatusOf("Le serveur a répondu HTTP 503.")).toBe(503);
    expect(httpStatusOf("Crédit épuisé (402) chez le fournisseur.")).toBe(402);
    expect(httpStatusOf("Le modèle n'a pas répondu")).toBeNull();
    const info = describeChatError({
      code: "llm_error",
      message: "Le fournisseur a répondu HTTP 503 : réessayez plus tard.",
    });
    expect(info.code).toBe("http_error");
    expect(info.status).toBe(503);
    expect(info.title).toBe(ERROR_LABELS.title.http_error);
    // Le message RÉEL prime sur le libellé générique de la brique.
    expect(info.message).toBe("Le fournisseur a répondu HTTP 503 : réessayez plus tard.");
    expect(info.retryable).toBe(true);
  });

  it("un silence du modèle est reconnu même sans code", () => {
    const info = describeChatError({
      message: "Le flux s'est tu : inactivité de 90 s dépassée.",
    });
    expect(info.code).toBe("stream_idle");
    expect(info.kind).toBe("idle");
    expect(info.title).toBe(ERROR_LABELS.title.stream_idle);
  });

  it("l'abandon VOLONTAIRE n'est jamais réessayable", () => {
    const info = describeChatError({ code: "turn_aborted" });
    expect(info.kind).toBe("aborted");
    expect(info.retryable).toBe(false);
  });

  it("la carte DIT la même chose que la brique (parité de contenu)", () => {
    // Garde-fou : l'adaptateur ne réinvente pas les textes. Le titre et le
    // message décrits doivent se retrouver dans le rendu HTML de la brique.
    const err = { code: "http_error", message: "HTTP 500 : panne du fournisseur." };
    const info = describeChatError(err);
    const html = HolafChatError.renderErrorCard(err, { labels: ERROR_LABELS, action: false });
    expect(html).toContain(HolafChatError.escapeHtml(info.title));
    expect(html).toContain(HolafChatError.escapeHtml(info.message));
  });
});

/* ─── 2. Rendu de la carte ───────────────────────────────────────────────── */

describe("rendu de la carte", () => {
  it("pose les classes de Yuki, le rôle et les attributs de la brique", () => {
    const { container, cards } = setup();
    const card = cards.show({ code: "stream_network", message: "La connexion a été coupée." });
    expect(card).not.toBeNull();
    expect(container.children[0]).toBe(card);
    const node = card as unknown as FakeElement;
    expect(node.className).toBe(ERROR_CARD_CLASS);
    expect(node.getAttribute("role")).toBe("alert");
    // Même convention que la brique : l'erreur reste interrogeable à l'identique.
    expect(node.getAttribute("data-error-code")).toBe("stream_network");
    expect(node.getAttribute("data-error-kind")).toBe("network");
    expect(node.children[0]?.className).toBe(ERROR_CARD_CLASSES.title);
    expect(node.children[1]?.className).toBe(ERROR_CARD_CLASSES.message);
    expect(node.flat).toContain("Connexion perdue");
    expect(node.flat).toContain("La connexion a été coupée.");
  });

  it("n'ajoute AUCUN bouton quand la relance n'est pas demandée", () => {
    const { cards } = setup();
    const card = cards.show({ code: "llm_error" }, { retry: false }) as unknown as FakeElement;
    expect(buttonOf(card)).toBeNull();
  });

  it("un message absent tombe sur le libellé FRANÇAIS de la brique (jamais un vide)", () => {
    const { cards } = setup();
    const card = cards.show({ code: "llm_error" }, { retry: false }) as unknown as FakeElement;
    const message = card.children.find(
      (child) => child.className === ERROR_CARD_CLASSES.message,
    );
    // La brique fournit un message par défaut : la carte ne rend donc jamais une
    // ligne vide (le libellé est le nôtre, pas l'anglais de la brique).
    expect(message?.textContent).toBe(ERROR_LABELS.message.llm_error());
  });
});

/* ─── 3. Bouton : actif seulement tour au repos + connecté + réessayable ─── */

describe("bouton « Réessayer »", () => {
  it("désactivé au rendu, ouvert au `refresh` quand le tour est terminé", () => {
    const { cards, enabled } = setup({ retryable: false });
    const card = cards.show({ code: "llm_error", message: "Échec." }, { retry: true });
    const button = buttonOf(card as unknown as FakeElement);
    expect(button).not.toBeNull();
    // Le tour est encore « en cours » au moment du rendu : rien ne part.
    expect(button?.disabled).toBe(true);
    enabled.value = true;
    cards.refresh();
    expect(button?.disabled).toBe(false);
    // L'état redevient défavorable (nouveau tour, coupure) : il se referme.
    enabled.value = false;
    cards.refresh();
    expect(button?.disabled).toBe(true);
  });

  it("une erreur NON réessayable garde le bouton fermé, même au repos", () => {
    const { cards, enabled } = setup({ retryable: true });
    const card = cards.show({ code: "turn_aborted" }, { retry: true }) as unknown as FakeElement;
    cards.refresh();
    expect(buttonOf(card)?.disabled).toBe(true);
    expect(enabled.value).toBe(true);
  });

  it("le clic relance UNE fois, avec la description typée", () => {
    const { cards, onRetry } = setup({ retryable: true });
    const card = cards.show(
      { code: "stream_idle", message: "Le flux s'est tu." },
      { retry: true },
    ) as unknown as FakeElement;
    cards.refresh();
    buttonOf(card)?.fire("click");
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0]).toMatchObject({
      code: "stream_idle",
      kind: "idle",
      retryable: true,
    });
  });

  it("un bouton fermé ne relance rien", () => {
    const { cards, onRetry } = setup({ retryable: false });
    const card = cards.show({ code: "llm_error" }, { retry: true }) as unknown as FakeElement;
    cards.refresh();
    buttonOf(card)?.fire("click");
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("UNE seule carte relance : la précédente est neutralisée", () => {
    const { cards, onRetry } = setup({ retryable: true });
    const premiere = cards.show({ code: "llm_error" }, { retry: true }) as unknown as FakeElement;
    cards.refresh();
    const seconde = cards.show({ code: "stream_idle" }, { retry: true }) as unknown as FakeElement;
    cards.refresh();
    expect(buttonOf(premiere)?.disabled).toBe(true);
    expect(buttonOf(seconde)?.disabled).toBe(false);
    buttonOf(premiere)?.fire("click");
    expect(onRetry).not.toHaveBeenCalled();
    buttonOf(seconde)?.fire("click");
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

/* ─── 4. Retrait : la carte ET sa bulle, jamais le fil ───────────────────── */

describe("retrait de la carte au moment de la relance", () => {
  it("retire la BULLE hôte (carte comprise)", () => {
    const { container, cards } = setup();
    const bulle = new FakeElement("div");
    container.appendChild(bulle);
    const card = cards.show({ code: "llm_error" }, { parent: bulle, host: bulle, retry: true });
    expect(bulle.children[0]).toBe(card);
    expect(cards.removeCard()).toBe(true);
    expect(container.children).toHaveLength(0);
    expect(cards.current()).toBeNull();
  });

  it("ne retire QUE la carte quand elle est posée directement dans le fil", () => {
    const { container, cards } = setup();
    cards.show({ code: "llm_error" }, { retry: true });
    expect(container.children).toHaveLength(1);
    expect(cards.removeCard()).toBe(true);
    // Le conteneur du fil n'est JAMAIS emporté.
    expect(container.children).toHaveLength(0);
    expect(container.parentNode).toBeNull();
  });

  it("sans carte active, le retrait ne fait rien", () => {
    const { cards } = setup();
    expect(cards.removeCard()).toBe(false);
  });
});

/* ─── 5. Garde-fous STATIQUES (câblage, CSP, identité) ───────────────────── */

describe("câblage et garde-fous de la source", () => {
  const ui = (name: string): string =>
    readFileSync(join(process.cwd(), "public", "ui", name), "utf8");
  const codeOf = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("la brique est VENDORISÉE (version pinnée) et importée en module relatif", () => {
    const source = ui("error-card.js");
    expect(source).toContain('from "./vendor/holaf/holaf-chat-error.js"');
    const manifest = JSON.parse(ui("vendor/holaf/holaf-manifest.json"));
    expect(manifest.error).toBe("0.1.0");
    // La copie vendorisée est bien la brique (aucune retouche locale).
    const vendored = ui("vendor/holaf/holaf-chat-error.js");
    expect(vendored).toContain('const VERSION = "0.1.0"');
    expect(vendored).toContain("renderErrorCard");
  });

  it("aucun balisage injecté, aucun style imposé, aucune classe d'un autre hôte", () => {
    const code = codeOf(ui("error-card.js"));
    expect(code).not.toContain("innerHTML");
    expect(code).not.toContain("outerHTML");
    expect(code).not.toContain("style=");
    // L'apparence est celle de Yuki : les classes de la brique ne sont pas recopiées.
    expect(code).not.toContain("holaf-chat-error__");
    expect(code).not.toContain("blobby");
    // La description typée vient de la brique, jamais réimplémentée ici.
    expect(code).toContain("HolafChatError.describeError");
    expect(code).toContain("HolafChatError.normalizeCode");
  });

  it("app.js affiche la carte là où il affichait une erreur de tour", () => {
    const code = codeOf(ui("app.js"));
    // Échec d'un run : la carte remplace la note en texte brut.
    expect(code).toContain('{ code: "llm_error", message: frame.errorMessage ?? "" }');
    // Repli explicite si la carte ne peut pas être construite.
    expect(code).toContain("if (carte === null && currentRenderer) currentRenderer.setText(note)");
    // Refus de relance : dit dans une modale, jamais silencieux.
    expect(code).toContain('frame.code === "retry_unavailable"');
    // La relance passe par la trame DÉDIÉE, jamais par un nouvel envoi.
    expect(code).toContain('sendRaw({ type: "retry" })');
    expect(code).toContain("function relancerDernierTour()");
  });
});
