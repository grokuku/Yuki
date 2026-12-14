/**
 * RELANCE DU DERNIER MESSAGE UTILISATEUR (VRAI `src/pi/sdk-host.ts`).
 *
 * ⚠️ CE QUE CE FICHIER VERROUILLE — le cœur du bouton « Réessayer » :
 *  - la relance REJOUE le message déjà envoyé : elle ne crée pas un SECOND
 *    message utilisateur. C'est ce qui distingue `retryLastTurn` d'un `send` avec
 *    le même texte, lequel ajouterait une entrée au transcript ET au JSONL de
 *    session (le message apparaîtrait alors deux fois après reconnexion) ;
 *  - le chemin passe par le RETOUR EN ARRIÈRE de la session (`navigateTree`), donc
 *    AVANT le message : le tour raté disparaît de l'historique ;
 *  - le texte rejoué est le texte STOCKÉ (fichiers/sources compris), avec UN SEUL
 *    repère d'horodatage (il est reposé, pas empilé), et les images du message
 *    d'origine repartent avec lui ;
 *  - un tour EN COURS est refusé (`PiHostError`) — sinon le message serait
 *    injecté comme consigne (steer) au lieu de relancer ;
 *  - un refus du SDK (`navigateTree` annulé) ne laisse AUCUN état à moitié modifié.
 *
 * Le runtime SDK est STUBÉ (`navigateTree` reproduit le contrat public du SDK :
 * la feuille repasse AVANT un message utilisateur et le texte remonte à
 * l'appelant) ; le VRAI `send` / `startRun` / miroir de transcript du host, eux,
 * sont exercés.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { PiEvent, PiLogger } from "../../src/pi/types.js";

const stub = vi.hoisted(() => ({
  sessionListeners: new Set<(event: unknown) => void>(),
  emit: (event: unknown): void => {
    for (const listener of [...stub.sessionListeners]) listener(event);
  },
  /** Textes reçus par `session.prompt` (tours normaux ET relances). */
  prompts: [] as string[],
  /** Identifiants visités par `navigateTree` (retour en arrière). */
  navigated: [] as string[],
  /** Options d'images reçues par chaque `prompt`. */
  images: [] as Array<unknown>,
  /** Force l'annulation du prochain `navigateTree` (refus du SDK). */
  cancelNextNavigation: false,
  /** Résout le prompt en cours (garde le run ouvert). */
  releasePrompt: undefined as unknown,
  /** Gestionnaire de session RÉEL du host (pour simuler la persistance du SDK). */
  manager: undefined as unknown,
}));

vi.mock("../../src/pi/sdk/session-factory.js", () => ({
  createLightRuntime: async (options: {
    sessionManager: {
      getSessionId(): string;
      getSessionName(): string | undefined;
      getSessionFile(): string | undefined;
      getBranch(): unknown[];
    };
  }) => {
    stub.manager = options.sessionManager;
    const manager = options.sessionManager as unknown as {
      getEntry(id: string): { id: string; type?: string; parentId?: unknown; message?: unknown } | undefined;
      branch(id: string): void;
      resetLeaf(): void;
    };
    const session = {
      sessionId: options.sessionManager.getSessionId(),
      subscribe: (cb: (event: unknown) => void) => {
        stub.sessionListeners.add(cb);
        return () => stub.sessionListeners.delete(cb);
      },
      prompt: async (text: string, promptOptions?: { images?: unknown }) => {
        stub.prompts.push(text);
        stub.images.push(promptOptions?.images);
        stub.emit({ type: "agent_start" });
        await new Promise<void>((resolve) => {
          stub.releasePrompt = resolve;
        });
      },
      // ⚠️ CONTRAT DU SDK reproduit : revenir sur un message UTILISATEUR place la
      // feuille AVANT lui et rend son texte (c'est ce que fait `navigateTree`).
      navigateTree: async (targetId: string) => {
        stub.navigated.push(targetId);
        if (stub.cancelNextNavigation) return { cancelled: true };
        const entry = manager.getEntry(targetId);
        if (!entry) throw new Error(`Entry ${targetId} not found`);
        const message = entry.message as { role?: unknown; content?: unknown } | undefined;
        if (entry.type === "message" && message?.role === "user") {
          if (typeof entry.parentId === "string" && entry.parentId !== "") manager.branch(entry.parentId);
          else manager.resetLeaf();
          const content = message.content;
          const text =
            typeof content === "string"
              ? content
              : Array.isArray(content)
                ? content
                    .map((block: { type?: string; text?: string }) =>
                      block?.type === "text" && typeof block.text === "string" ? block.text : "",
                    )
                    .join("")
                : "";
          return { cancelled: false, editorText: text };
        }
        manager.branch(targetId);
        return { cancelled: false };
      },
      steer: async () => undefined,
      abort: async () => undefined,
      sessionManager: options.sessionManager,
    };
    return { session, dispose: async () => undefined };
  },
}));

vi.mock("../../src/pi/sdk/model-runtime.js", () => ({
  getSharedModelRuntime: async () => ({}),
  resolveSdkModel: () => undefined,
  resolveSdkThinking: () => undefined,
}));

import { createSdkPiHost } from "../../src/pi/sdk-host.js";

const noopLogger: PiLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const temps: string[] = [];
const hosts: Array<{ stop(): Promise<void> }> = [];

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeHost() {
  const dir = mkdtempSync(join(tmpdir(), "yuki-sdk-retry-"));
  temps.push(dir);
  const host = createSdkPiHost({
    agentDir: join(dir, "agent"),
    cwd: join(dir, "workspace"),
    home: join(dir, "home"),
    sessionsDir: join(dir, "sessions"),
    systemPrompt: "prompt système de test",
    logger: noopLogger,
  });
  hosts.push(host);
  return host;
}

/** Gestionnaire de session réel du host, typé au strict nécessaire. */
type Manager = {
  appendMessage(message: unknown): string;
  getBranch(): Array<{ id: string; type?: string; message?: { role?: unknown } }>;
};

const manager = (): Manager => stub.manager as unknown as Manager;

/**
 * `retryLastTurn` est OPTIONNEL dans la façade (rétro-compatibilité des doubles) :
 * sur le vrai host il existe toujours, et ces tests le prouvent (`!`).
 */
const retry = (
  host: ReturnType<typeof createSdkPiHost>,
  sessionId: string,
  opts?: { timezone?: string },
): Promise<{ runId: string; sessionId: string; queued: boolean }> =>
  host.retryLastTurn!(sessionId, opts);

/** Termine le run en cours par une ERREUR (le scénario qui affiche la carte). */
function failRun(): void {
  const release = stub.releasePrompt as (() => void) | undefined;
  release?.();
  stub.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "HTTP 500 : panne du fournisseur.",
      timestamp: Date.now(),
    },
  });
}

/** Termine le run en cours normalement (le tour suivant peut partir). */
function finishRun(): void {
  const release = stub.releasePrompt as (() => void) | undefined;
  release?.();
  stub.emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "réponse" }],
      stopReason: "stop",
      timestamp: Date.now(),
    },
  });
}

/** Simule la PERSISTANCE du SDK : le prompt utilisateur est écrit dans le JSONL. */
function persistUserMessage(text: string, images?: Array<{ data: string; mimeType: string }>): string {
  const content =
    images === undefined
      ? [{ type: "text", text }]
      : [{ type: "text", text }, ...images.map((image) => ({ type: "image", ...image }))];
  return manager().appendMessage({ role: "user", content, timestamp: Date.now() });
}

afterEach(async () => {
  stub.sessionListeners.clear();
  stub.prompts.length = 0;
  stub.navigated.length = 0;
  stub.images.length = 0;
  stub.cancelNextNavigation = false;
  stub.releasePrompt = undefined;
  stub.manager = undefined;
  for (const host of hosts.splice(0)) await host.stop();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sdk-host réel — RELANCE du dernier message utilisateur", () => {
  it("rejoue le MÊME message : aucun doublon dans le transcript, un seul repère d'horodatage", async () => {
    const host = makeHost();
    const events: PiEvent[] = [];
    host.subscribeAll((event) => events.push(event));
    await host.start();
    const sessionId = host.currentSessionId()!;

    // 1. Un tour part et ÉCHOUE (le scénario qui affiche la carte d'erreur).
    host.send(sessionId, "corrige le bug");
    await delay(5);
    failRun();
    await delay(20);

    // 2. Le SDK a persisté le message utilisateur (préfixe d'horodatage compris).
    const { buildStoredUserText } = await import("../../src/pi/timestamp.js");
    const storedText = buildStoredUserText("corrige le bug", { at: new Date() });
    const entryId = persistUserMessage(storedText);
    // Le tour en erreur n'a produit AUCUNE entrée assistant dans le miroir : le
    // transcript ne porte donc qu'un message utilisateur.
    expect(host.getState(sessionId)?.transcript.filter((e) => e.role === "user")).toHaveLength(1);

    // 3. RELANCE.
    const handle = await retry(host, sessionId, { timezone: "UTC" });
    await delay(5);

    // Retour en arrière sur LE message utilisateur (pas sur le tour raté).
    expect(stub.navigated).toEqual([entryId]);
    // Deux prompts au total : le tour initial, puis la RELANCE du MÊME texte.
    expect(stub.prompts).toHaveLength(2);
    const relance = stub.prompts[1] ?? "";
    expect(relance).toContain("corrige le bug");
    // ⚠️ UN SEUL repère d'horodatage : il est REPOSÉ, jamais empilé.
    expect(relance.match(/\[horodatage\]/g) ?? []).toHaveLength(1);
    // ⚠️ AUCUN second message utilisateur : le fil (et un rechargement) n'en
    // montre qu'un.
    const utilisateurs = (host.getState(sessionId)?.transcript ?? []).filter(
      (entry) => entry.role === "user",
    );
    expect(utilisateurs).toHaveLength(1);
    expect(utilisateurs[0]?.text).toBe("corrige le bug");
    // Un nouveau run est bien annoncé pour cette relance.
    expect(events.filter((e) => e.type === "run_started")).toHaveLength(2);
    expect(handle.runId).not.toBe("");
  });

  it("les IMAGES du message d'origine repartent avec la relance", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;

    host.send(sessionId, "regarde cette capture");
    await delay(5);
    failRun();
    await delay(20);
    const { buildStoredUserText } = await import("../../src/pi/timestamp.js");
    persistUserMessage(buildStoredUserText("regarde cette capture", { at: new Date() }), [
      { data: "QUJD", mimeType: "image/png" },
    ]);

    await retry(host, sessionId);
    await delay(5);
    expect(stub.images[1]).toEqual([{ type: "image", data: "QUJD", mimeType: "image/png" }]);
  });

  it("un tour EN COURS est REFUSÉ (sinon la relance serait une consigne injectée)", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;

    host.send(sessionId, "travail en cours");
    await delay(5);
    // Le run n'est PAS terminé : la relance doit être refusée, sans navigation.
    await expect(retry(host, sessionId)).rejects.toMatchObject({
      code: "PI_PROMPT_REJECTED",
    });
    expect(stub.navigated).toEqual([]);
    expect(stub.prompts).toHaveLength(1);
    finishRun();
  });

  it("sans message utilisateur dans l'historique, la relance est refusée", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;
    await expect(retry(host, sessionId)).rejects.toMatchObject({
      code: "PI_PROMPT_REJECTED",
    });
    expect(stub.prompts).toEqual([]);
  });

  it("un retour en arrière ANNULÉ par le SDK ne modifie rien", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;

    host.send(sessionId, "premier essai");
    await delay(5);
    failRun();
    await delay(20);
    const { buildStoredUserText } = await import("../../src/pi/timestamp.js");
    persistUserMessage(buildStoredUserText("premier essai", { at: new Date() }));

    stub.cancelNextNavigation = true;
    await expect(retry(host, sessionId)).rejects.toMatchObject({ code: "PI_ABORTED" });
    // Aucun prompt supplémentaire, et le message utilisateur est TOUJOURS là.
    expect(stub.prompts).toHaveLength(1);
    expect(
      (host.getState(sessionId)?.transcript ?? []).filter((entry) => entry.role === "user"),
    ).toHaveLength(1);
  });
});
