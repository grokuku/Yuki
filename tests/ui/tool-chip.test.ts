/**
 * PASTILLES D'APPELS D'OUTILS dans le fil (brique holaf `toolchip`).
 *
 * ⚠️ Ce que ce fichier verrouille :
 *  - une pastille est REPLIÉE par défaut et n'expose son détail (arguments et
 *    RÉSULTAT) qu'au DÉPLIAGE — un tour qui enchaîne vingt appels ne coûte rien ;
 *  - deux appels IDENTIQUES CONSÉCUTIFS fusionnent sur la MÊME pastille (« ×N ») ;
 *    un appel différent coupe le groupe (la même action repart sur une pastille
 *    NEUVE, jamais un total agrégé à distance) ;
 *  - après RECHARGEMENT, `restore(entry.tools)` reproduit les MÊMES pastilles,
 *    regroupement compris, avec le résultat relu dans la session ;
 *  - les libellés sont FRANÇAIS et passent par la table de Yuki (aucun texte en
 *    dur dans la structure, aucune classe d'un autre projet) ;
 *  - aucun `innerHTML`, aucun style en ligne (CSP `style-src 'self'`).
 *
 * Le rendu réel (géométrie, pliage au clic) est mesuré dans le navigateur ; ici
 * on teste la LOGIQUE et l'ARBRE avec un DOM minimal simulé (aucune dépendance).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createToolChips,
  toolChipDetail,
  toolChipLabel,
  TOOL_CHIP_CLASS,
  TOOL_CHIP_CLASSES,
  TOOL_SHORT_LABELS,
} from "../../public/ui/tool-chip.js";
import HolafChatToolChip from "../../public/ui/vendor/holaf/holaf-chat-toolchip.js";

/* ─── DOM minimal (aucune dépendance) : assez pour la pastille + son état ─── */

class FakeElement {
  className = "";
  textContent = "";
  title = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(
    readonly tagName: string,
    readonly ownerDocument: FakeDocument,
  ) {}

  get classList() {
    const self = this;
    return {
      contains(name: string): boolean {
        return self.className.split(/\s+/).includes(name);
      },
    };
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get nextSibling(): FakeElement | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index < 0 ? null : (this.parentNode.children[index + 1] ?? null);
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.remove();
    this.children.push(child);
    child.parentNode = this;
    return child;
  }

  insertBefore(child: FakeElement, reference: FakeElement | null): FakeElement {
    if (child.parentNode) child.remove();
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((entry) => entry !== handler),
    );
  }

  /** Déclenche un écouteur comme le ferait le navigateur. */
  fire(type: string, event: unknown = { target: this, preventDefault() {} }): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

function setup() {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  return { doc, container };
}

/** La pastille d'un fil (seul enfant de type pastille du conteneur). */
function chipsOf(container: FakeElement): FakeElement[] {
  return container.children.filter((child) => child.className.includes(TOOL_CHIP_CLASS));
}

function labelOf(chip: FakeElement): string {
  const label = chip.children.find((child) => child.className === TOOL_CHIP_CLASSES.label);
  return label?.textContent ?? "";
}

function detailOf(chip: FakeElement): FakeElement | undefined {
  return chip.children.find((child) => child.className === TOOL_CHIP_CLASSES.detail);
}

/* ─── Libellés et détail (cœur, sans DOM) ────────────────────────────────── */

describe("libellés d'outils", () => {
  it("traduit les outils de Yuki et retombe sur le nom technique", () => {
    expect(toolChipLabel("lire_fichier")).toBe("Lecture");
    expect(toolChipLabel("generer_image")).toBe("Image");
    expect(toolChipLabel("delegate")).toBe("Délégation");
    // Outil inconnu : le nom technique, JAMAIS une chaîne vide (pastille muette).
    expect(toolChipLabel("outil_inconnu")).toBe("outil_inconnu");
  });

  it("aucun libellé n'est vide", () => {
    for (const [name, label] of Object.entries(TOOL_SHORT_LABELS)) {
      expect(name.length).toBeGreaterThan(0);
      expect(String(label).trim().length).toBeGreaterThan(0);
    }
  });

  it("un outil MCP n'affiche jamais son nom TECHNIQUE brut (lot 3)", () => {
    // ⚠️ Le nom vient du SERVEUR (`mcp_<serveur>_<outil>`) : aucune traduction
    // écrite à la main ne peut l'énumérer. Le libellé reste lisible sans jamais
    // être vide, même pour un nom dégénéré.
    expect(toolChipLabel("mcp_comfy_local_creer_image")).toBe("MCP · comfy local creer image");
    expect(toolChipLabel("mcp_comfy_local_creer_image")).not.toBe("mcp_comfy_local_creer_image");
    expect(toolChipLabel("mcp_")).toBe("Outil MCP");
    // Les outils maison ne sont pas touchés par la règle de préfixe.
    expect(toolChipLabel("lire_fichier")).toBe("Lecture");
  });

  it("compose le détail : arguments, résultat, échec", () => {
    const detail = toolChipDetail([
      { name: "lire_fichier", args: '{"path":"a.txt"}', result: "contenu" },
    ]);
    expect(detail).toContain("Arguments");
    expect(detail).toContain('"path"');
    expect(detail).toContain("Résultat");
    expect(detail).toContain("contenu");
    expect(detail).not.toContain("Échec");

    const failed = toolChipDetail([{ name: "run_command", args: "ls", isError: true }]);
    expect(failed).toContain("Échec");
    // Un appel sans argument le DIT (jamais un bloc vide).
    expect(toolChipDetail([{ name: "lister_fichiers" }])).toContain("aucun argument");
  });
});

/* ─── Direct : regroupement ×N et dépliage ───────────────────────────────── */

describe("pastilles en direct", () => {
  it("affiche « ⚡ libellé », replié, sans détail construit", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showCall({ runId: "r1", callId: "c1", tool: "lire_fichier", args: '{"p":"a"}' }, null);

    const list = chipsOf(container);
    expect(list).toHaveLength(1);
    expect(labelOf(list[0])).toBe("⚡ Lecture");
    // REPLIÉ par défaut : aucun détail créé (aucun coût pendant le flux).
    expect(detailOf(list[0])).toBeUndefined();
    expect(list[0].getAttribute("data-expanded")).toBeNull();
    expect(list[0].getAttribute("aria-expanded")).toBe("false");
  });

  it("fusionne deux appels IDENTIQUES consécutifs en « ×2 »", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showCall({ runId: "r1", callId: "c1", tool: "lire_fichier" }, null);
    chips.showCall({ runId: "r1", callId: "c2", tool: "lire_fichier" }, null);

    const list = chipsOf(container);
    expect(list).toHaveLength(1);
    expect(labelOf(list[0])).toBe("⚡ Lecture ×2");
    expect(list[0].dataset.actionCount).toBe("2");
  });

  it("coupe le groupe quand l'outil change, et ne totalise jamais à distance", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showCall({ runId: "r1", callId: "c1", tool: "lire_fichier" }, null);
    chips.showCall({ runId: "r1", callId: "c2", tool: "run_command" }, null);
    chips.showCall({ runId: "r1", callId: "c3", tool: "lire_fichier" }, null);

    const list = chipsOf(container);
    expect(list.map(labelOf)).toEqual(["⚡ Lecture", "⚡ Commande", "⚡ Lecture"]);
  });

  it("déplie au clic et montre les arguments puis le résultat", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showCall({ runId: "r1", callId: "c1", tool: "lire_fichier", args: '{"p":"a.txt"}' }, null);
    const chip = chipsOf(container)[0];

    // Clic : la brique bascule (repli → dépli) et construit le détail.
    chip.fire("click");
    expect(chip.getAttribute("data-expanded")).toBe("1");
    const detail = detailOf(chip);
    expect(detail?.textContent).toContain("Arguments");
    expect(detail?.textContent).toContain('"p"');
    expect(detail?.textContent).not.toContain("Résultat");

    // Le RÉSULTAT arrive ensuite : le détail DÉJÀ ouvert est réécrit.
    chips.showResult({ runId: "r1", callId: "c1", tool: "lire_fichier", result: "contenu du fichier" });
    expect(detailOf(chip)?.textContent).toContain("contenu du fichier");

    // Second clic : replié (le détail reste dans l'arbre, masqué par CSS).
    chip.fire("click");
    expect(chip.getAttribute("data-expanded")).toBeNull();
  });

  it("un résultat SANS appel affiché ne crée aucune pastille", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showResult({ runId: "r1", callId: "inconnu", tool: "lire_fichier", result: "x" });
    expect(chipsOf(container)).toHaveLength(0);
  });

  it("reset() oublie l'état des groupes (fil reconstruit)", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.showCall({ runId: "r1", callId: "c1", tool: "lire_fichier" }, null);
    const before = chipsOf(container)[0];
    chips.reset();
    chips.showCall({ runId: "r1", callId: "c2", tool: "lire_fichier" }, null);
    const list = chipsOf(container);
    // Le groupe précédent n'existe plus : l'appel NE fusionne PAS avec lui — il
    // ouvre une pastille neuve (le fil a été reconstruit entre-temps).
    expect(list).toHaveLength(2);
    expect(list[1]).not.toBe(before);
    expect(labelOf(list[1])).toBe("⚡ Lecture");
  });
});

/* ─── Rechargement : reconstruction depuis le transcript ─────────────────── */

describe("pastilles après rechargement", () => {
  it("reproduit le regroupement ×N et le résultat relus de la session", () => {
    const { container, doc } = setup();
    const chips = createToolChips({ container });
    // Bulle de la réponse : les pastilles du tour se placent AVANT elle.
    const bubble = doc.createElement("div");
    container.appendChild(bubble);

    chips.restore(
      [
        { id: "a", name: "lire_fichier", args: '{"p":"a.txt"}', result: "A" },
        { id: "b", name: "lire_fichier", args: '{"p":"b.txt"}', result: "B" },
        { id: "c", name: "run_command", args: "ls", result: "ok" },
      ],
      bubble,
    );

    const list = chipsOf(container);
    expect(list.map(labelOf)).toEqual(["⚡ Lecture ×2", "⚡ Commande"]);
    // Les pastilles précèdent bien la bulle de la réponse.
    expect(container.children.indexOf(list[1])).toBeLessThan(
      container.children.indexOf(bubble),
    );

    // Le détail du groupe fusionné couvre les DEUX appels (aucun résultat perdu).
    list[0].fire("click");
    const detail = detailOf(list[0])?.textContent ?? "";
    expect(detail).toContain("A");
    expect(detail).toContain("B");
  });

  it("ne rend rien pour une entrée sans appel", () => {
    const { container } = setup();
    const chips = createToolChips({ container });
    chips.restore([], null);
    chips.restore(undefined as unknown as [], null);
    expect(container.children).toHaveLength(0);
  });
});

/* ─── Garde-fous STATIQUES (câblage, CSP, aucune identité d'un autre projet) ─ */

describe("câblage et garde-fous de la source", () => {
  const ui = (name: string): string =>
    readFileSync(join(process.cwd(), "public", "ui", name), "utf8");
  const codeOf = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("la brique est VENDORISÉE et importée en module relatif", () => {
    const source = ui("tool-chip.js");
    expect(source).toContain('from "./vendor/holaf/holaf-chat-toolchip.js"');
    const manifest = JSON.parse(ui("vendor/holaf/holaf-manifest.json"));
    expect(manifest.toolchip).toBe("0.2.0");
  });

  it("n'injecte aucun balisage et n'impose aucun style (CSP + identité Yuki)", () => {
    const code = codeOf(ui("tool-chip.js"));
    expect(code).not.toContain("innerHTML");
    expect(code).not.toContain("outerHTML");
    expect(code).not.toContain("style=");
    // Aucune classe d'un autre hôte (Blobby) n'est recopiée.
    expect(code).not.toContain("blobby");
    // L'apparence reste à Yuki : la brique ne reçoit AUCUN style de repli.
    expect(code).toContain("collapsedStyle: {}");
    expect(code).toContain("expandedStyle: {}");
    // Le regroupement appartient à la brique, jamais réimplémenté ici.
    expect(code).toContain("HolafChatToolChip.canMerge");
    expect(code).toContain("HolafChatToolChip.groupToolCalls");
  });

  it("app.js traite les trames d'outil AVANT le curseur `seq` et restaure le rechargement", () => {
    const code = codeOf(ui("app.js"));
    // On se place DANS `handleFrame` : le même test de `seq` existe aussi pour
    // les fils d'arrière-plan (store), plus haut dans le fichier.
    const source = code.slice(code.indexOf("function handleFrame(frame)"));
    expect(source.length).toBeGreaterThan(0);
    const toolCallAt = source.indexOf('if (type === "tool_call")');
    const seqAt = source.indexOf("if (typeof frame.seq === \"number\" && frame.seq > 0)");
    expect(toolCallAt).toBeGreaterThan(0);
    expect(seqAt).toBeGreaterThan(0);
    // Trame de CONTRÔLE : traitée avant le curseur (sinon comptée comme doublon).
    expect(toolCallAt).toBeLessThan(seqAt);
    expect(source).toContain('if (type === "tool_result")');
    // Rechargement : les pastilles reviennent depuis `entry.tools` (rendu de
    // l'entrée de transcript, hors de `handleFrame`).
    expect(code).toContain("toolChips.restore(tools, div)");
    expect(code).toContain("toolChips.restore(tools, null)");
  });
});

describe("compatibilité avec la brique vendorisée", () => {
  it("expose l'API attendue par l'hôte", () => {
    for (const name of ["canMerge", "mergeCalls", "groupToolCalls", "chipText", "createToolChip"]) {
      expect(typeof (HolafChatToolChip as unknown as Record<string, unknown>)[name]).toBe(
        "function",
      );
    }
  });
});
