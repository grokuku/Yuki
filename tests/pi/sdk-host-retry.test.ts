/**
 * RELANCE DU DERNIER MESSAGE UTILISATEUR (VRAI `src/pi/sdk-host.ts`).
 *
 * ⚠️ CE QUE CE FICHIER VERROUILLE — le cœur du bouton « Réessayer » :
 *  - la relance REJOUE le message déjà envoyé : elle ne crée pas un SECOND
 *    message utilisateur. C'est ce qui distingue `retryLastTurn` d'un `send` avec
 *    le même texte, lequel ajouterait une entrée au transcript ET au JSONL de
 *    session (le message apparaîtrait alors deux fois après reconnexion) ;
 *  - le chemin passe par le RETOUR EN ARRIÈRE de la session, donc AVANT le
 *    message : le tour raté disparaît de l'historique ;
 *  - ⚠️ LE CAS QUI A PRODUIT LE BUG DE PRODUCTION : un prompt REJETÉ sans la
 *    moindre réponse assistant (auth/réseau/4xx) laisse la feuille de session SUR
 *    le message utilisateur — et `navigateTree(targetId)` est alors un NO-OP
 *    (`{cancelled:false}` sans rien déplacer). Le rejeu devenait un ENFANT du
 *    message rejeté : le JSONL gardait DEUX entrées `user` pour un seul message
 *    envoyé, alors que le miroir n'en montrait qu'une. Le stub de
 *    `navigateTree` REPRODUIT ce retour anticipé, et la preuve se lit dans le
 *    fichier : `SessionManager.open(file)` puis `getBranch()` ;
 *  - un prompt SYNTHÉTIQUE (rapport de job, récapitulatif) n'est PAS relançable ;
 *  - le texte rejoué est le texte STOCKÉ (fichiers/sources compris), avec UN SEUL
 *    repère d'horodatage (il est reposé, pas empilé), et les images du message
 *    d'origine repartent avec lui ;
 *  - un tour EN COURS est refusé (`PiHostError`) — sinon le message serait
 *    injecté comme consigne (steer) au lieu de relancer ;
 *  - un refus du SDK (`navigateTree` annulé) ne laisse AUCUN état à moitié modifié.
 *
 * Le runtime SDK est STUBÉ, mais adossé au `SessionManager` RÉEL du SDK (le même
 * que celui du host) : le `prompt` simulé PERSISTE réellement ses messages, donc
 * le JSONL peut être rouvert et relu comme au redémarrage.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { REPORT_HEADER } from "../../src/delegation/report.js";
import { transcriptFromEntries } from "../../src/pi/events.js";
import { ORIGIN_JOB_REPORT } from "../../src/pi/synthetic.js";
import type { PiEvent, PiLogger } from "../../src/pi/types.js";

/** Gestionnaire de session RÉEL, typé au strict nécessaire. */
type Manager = ReturnType<typeof SessionManager.create>;

/** Message utilisateur persisté, tel que le SDK l'écrit. */
const userMessage = (text: string, images?: unknown[]) => ({
  role: "user",
  content:
    images === undefined ? [{ type: "text", text }] : [{ type: "text", text }, ...images],
  timestamp: Date.now(),
});

const assistantMessage = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
  timestamp: Date.now(),
});

const assistantError = (message: string) => ({
  role: "assistant",
  content: [],
  stopReason: "error",
  errorMessage: message,
  timestamp: Date.now(),
});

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
  /** Garde le prompt en cours ouvert (pour tester le refus d'un tour en cours). */
  holdPrompt: false,
  /** Résout le prompt retenu. */
  releasePrompt: undefined as unknown,
  /** Simulation du tour : reçoit le manager RÉEL et le texte du prompt. */
  onPrompt: undefined as unknown,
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
      getLeafId(): string | null;
      getEntry(id: string): unknown;
      buildSessionContext(): { messages: unknown[] };
    };
  }) => {
    stub.manager = options.sessionManager;
    const manager = options.sessionManager as unknown as Manager & {
      getEntry(id: string):
        | { type?: string; parentId?: string | null; message?: unknown }
        | undefined;
    };
    // L'état de l'agent, que `navigateTree` (et le host) reconstruisent : le
    // stub le porte comme le vrai SDK, sinon on ne peut pas vérifier que le
    // message rejeté sort bien du CONTEXTE du modèle.
    const agent = { state: { messages: [] as unknown[] } };
    const entryText = (message: unknown): string => {
      const content = (message as { content?: unknown })?.content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .map((block: { type?: string; text?: string }) =>
          block?.type === "text" && typeof block.text === "string" ? block.text : "",
        )
        .join("");
    };
    const session = {
      sessionId: options.sessionManager.getSessionId(),
      agent,
      subscribe: (cb: (event: unknown) => void) => {
        stub.sessionListeners.add(cb);
        return () => stub.sessionListeners.delete(cb);
      },
      prompt: async (text: string, promptOptions?: { images?: unknown }) => {
        stub.prompts.push(text);
        stub.images.push(promptOptions?.images);
        stub.emit({ type: "agent_start" });
        if (stub.holdPrompt) {
          await new Promise<void>((resolve) => {
            stub.releasePrompt = resolve;
          });
          return;
        }
        const onPrompt = stub.onPrompt as
          | ((m: Manager, text: string) => Promise<void>)
          | undefined;
        if (onPrompt) await onPrompt(manager as Manager, text);
      },
      // ⚠️ CONTRAT DU SDK REPRODUIT FIDÈLEMENT (`agent-session.js`,
      // `navigateTree`) : 1) le retour ANTICIPÉ quand la cible EST DÉJÀ la
      // feuille — `{cancelled:false}` sans déplacer la feuille ni reconstruire
      // l'état de l'agent ; 2) pour un message UTILISATEUR, la feuille repasse
      // AVANT lui (sur son `parentId`) et l'état de l'agent est reconstruit.
      navigateTree: async (targetId: string) => {
        stub.navigated.push(targetId);
        if (stub.cancelNextNavigation) return { cancelled: true };
        const oldLeafId = manager.getLeafId();
        if (targetId === oldLeafId) return { cancelled: false };
        const entry = manager.getEntry(targetId) as
          | { type?: string; parentId?: string | null; message?: unknown }
          | undefined;
        if (!entry) throw new Error(`Entry ${targetId} not found`);
        let newLeafId: string | null;
        let editorText: string | undefined;
        const message = entry.message as { role?: unknown } | undefined;
        if (entry.type === "message" && message?.role === "user") {
          newLeafId = entry.parentId ?? null;
          editorText = entryText(message);
        } else {
          newLeafId = targetId;
        }
        if (newLeafId === null) manager.resetLeaf();
        else manager.branch(newLeafId);
        agent.state.messages = manager.buildSessionContext().messages;
        return { cancelled: false, editorText };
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

/**
 * Journal des avertissements du host : l'assertion de cohérence JSONL ↔ miroir
 * de la relance SIGNALE ses divergences par `pi.retry.transcript.desync` — un
 * test doit pouvoir prouver qu'elle se TAIT quand tout est aligné.
 */
const warns: Array<{ message: string; fields?: Record<string, unknown> }> = [];
const spyLogger: PiLogger = {
  ...noopLogger,
  warn: (message, fields) => {
    warns.push(fields === undefined ? { message } : { message, fields });
  },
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
    logger: spyLogger,
  });
  hosts.push(host);
  return host;
}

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

/** ⚠️ Relit la SESSION COMME AU REDÉMARRAGE (JSONL rouvert, branche active). */
function reopenBranch(): Array<{ role?: string; text?: string }> {
  const file = manager().getSessionFile();
  expect(file).toBeDefined();
  const reopened = SessionManager.open(file!);
  return transcriptFromEntries(reopened.getBranch(), {
    syntheticUserPrefixes: [],
  }) as Array<{ role?: string; text?: string }>;
}

/** Messages utilisateur du MIROIR du host (transcript en mémoire). */
const mirrorUsers = (host: ReturnType<typeof createSdkPiHost>, sessionId: string) =>
  (host.getState(sessionId)?.transcript ?? []).filter((entry) => entry.role === "user");

afterEach(async () => {
  stub.sessionListeners.clear();
  stub.prompts.length = 0;
  stub.navigated.length = 0;
  stub.images.length = 0;
  warns.length = 0;
  stub.cancelNextNavigation = false;
  stub.holdPrompt = false;
  stub.releasePrompt = undefined;
  stub.onPrompt = undefined;
  stub.manager = undefined;
  for (const host of hosts.splice(0)) await host.stop();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sdk-host réel — RELANCE du dernier message utilisateur", () => {
  it("prompt REJETÉ sans aucune réponse : le JSONL relu ne contient qu'UNE entrée user", async () => {
    const host = makeHost();
    await host.start();
    const sessionId = host.currentSessionId()!;
    // Le fournisseur refuse le tour APRÈS que le SDK a persisté le message
    // utilisateur — exactement le cas de production (auth/réseau/4xx avant tout
    // assistant) : la feuille de session reste SUR le message utilisateur.
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      throw new Error("HTTP 400 : clé de modèle invalide.");
    };

    host.send(sessionId, "corrige le bug");
    await delay(20);
    // La feuille EST le message utilisateur : c'est ce qui rend `navigateTree`
    // no-op (la branche s'arrête sur lui).
    const managerRef = manager();
    const branches = managerRef.getBranch();
    const lastUser = branches[branches.length - 1] as {
      id: string;
      type?: string;
      message?: { role?: string };
    };
    expect(lastUser.type).toBe("message");
    expect((lastUser.message as { role?: string }).role).toBe("user");
    expect(managerRef.getLeafId()).toBe(lastUser.id);
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);

    // RELANCE (qui RÉUSSIT cette fois).
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      const assistant = assistantMessage("voilà la correction");
      m.appendMessage(assistant as never);
      stub.emit({ type: "message_end", message: assistant });
    };
    await retry(host, sessionId, { timezone: "UTC" });
    await delay(20);

    // ⚠️ LA PREUVE : le JSONL rouvert ne montre QU'UNE entrée `user`.
    const restored = reopenBranch();
    const users = restored.filter((entry) => entry.role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe("corrige le bug");
    expect(restored.filter((entry) => entry.role === "assistant")).toHaveLength(1);
    // Et le miroir dit la MÊME chose que la branche (une seule bulle).
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);
    // Le message rejeté est sorti du CONTEXTE du modèle (agent reconstruit).
    expect(stub.navigated).toEqual([lastUser.id]);
    // …et l'assertion de cohérence du host ne signale AUCUNE divergence.
    expect(warns.filter((w) => w.message === "pi.retry.transcript.desync")).toEqual([]);
  });

  it("tour raté AVEC réponse assistant : le cas normal reste correct (1 user + 1 assistant)", async () => {
    const host = makeHost();
    const events: PiEvent[] = [];
    host.subscribeAll((event) => events.push(event));
    await host.start();
    const sessionId = host.currentSessionId()!;
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      const assistant = assistantError("HTTP 500 : panne du fournisseur.");
      m.appendMessage(assistant as never);
      stub.emit({ type: "message_end", message: assistant });
    };

    host.send(sessionId, "corrige le bug");
    await delay(20);
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);

    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      const assistant = assistantMessage("voilà la correction");
      m.appendMessage(assistant as never);
      stub.emit({ type: "message_end", message: assistant });
    };
    const handle = await retry(host, sessionId, { timezone: "UTC" });
    await delay(20);

    // Deux prompts au total : le tour initial, puis la RELANCE du MÊME texte.
    expect(stub.prompts).toHaveLength(2);
    const relance = stub.prompts[1] ?? "";
    expect(relance).toContain("corrige le bug");
    // ⚠️ UN SEUL repère d'horodatage : il est REPOSÉ, jamais empilé.
    expect(relance.match(/\[horodatage\]/g) ?? []).toHaveLength(1);
    const restored = reopenBranch();
    expect(restored.filter((entry) => entry.role === "user")).toHaveLength(1);
    expect(restored.filter((entry) => entry.role === "assistant")).toHaveLength(1);
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);
    // Un nouveau run est bien annoncé pour cette relance.
    expect(events.filter((e) => e.type === "run_started")).toHaveLength(2);
    expect(handle.runId).not.toBe("");
  });

  it("les IMAGES du message d'origine repartent avec la relance", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;
    const image = { type: "image", data: "QUJD", mimeType: "image/png" };
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text, [image]) as never);
      throw new Error("HTTP 500 : panne du fournisseur.");
    };

    host.send(sessionId, "regarde cette capture");
    await delay(20);

    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text, [image]) as never);
      const assistant = assistantMessage("c'est bien une capture");
      m.appendMessage(assistant as never);
      stub.emit({ type: "message_end", message: assistant });
    };
    await retry(host, sessionId);
    await delay(20);
    expect(stub.images[1]).toEqual([{ type: "image", data: "QUJD", mimeType: "image/png" }]);
  });

  it("un tour EN COURS est REFUSÉ (sinon la relance serait une consigne injectée)", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;

    stub.holdPrompt = true;
    host.send(sessionId, "travail en cours");
    await delay(5);
    // Le run n'est PAS terminé : la relance doit être refusée, sans navigation.
    await expect(retry(host, sessionId)).rejects.toMatchObject({
      code: "PI_PROMPT_REJECTED",
    });
    expect(stub.navigated).toEqual([]);
    expect(stub.prompts).toHaveLength(1);
    // On referme le tour pour ne pas laisser un run en vol.
    stub.holdPrompt = false;
    const release = stub.releasePrompt as (() => void) | undefined;
    release?.();
    await delay(10);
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

  it("un prompt SYNTHÉTIQUE (rapport de job) n'est PAS relançable", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      throw new Error("HTTP 500 : panne du fournisseur.");
    };

    // 1. Un vrai message utilisateur, puis le rapport synthétique d'un job.
    host.send(sessionId, "lance la tâche");
    await delay(20);
    const report = `${REPORT_HEADER}\njob_id: abc\n--- résultat brut ---\nok`;
    host.send(sessionId, report, { origin: ORIGIN_JOB_REPORT });
    await delay(20);
    // Le prompt synthétique est bien dans la SESSION… mais pas dans le miroir.
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);
    expect(stub.prompts).toHaveLength(2);

    // 2. La relance est REFUSÉE : elle produirait une bulle « RAPPORT DE JOB… ».
    await expect(retry(host, sessionId)).rejects.toMatchObject({
      code: "PI_PROMPT_REJECTED",
      message: expect.stringContaining("prompt système"),
    });
    expect(stub.navigated).toEqual([]);
    expect(stub.prompts).toHaveLength(2);
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);
  });

  it("un retour en arrière ANNULÉ par le SDK ne modifie rien", async () => {
    const host = makeHost();
    host.subscribeAll(() => undefined);
    await host.start();
    const sessionId = host.currentSessionId()!;
    stub.onPrompt = async (m: SessionManager, text: string) => {
      m.appendMessage(userMessage(text) as never);
      throw new Error("HTTP 500 : panne du fournisseur.");
    };

    host.send(sessionId, "premier essai");
    await delay(20);

    stub.cancelNextNavigation = true;
    await expect(retry(host, sessionId)).rejects.toMatchObject({ code: "PI_ABORTED" });
    // Aucun prompt supplémentaire, et le message utilisateur est TOUJOURS là.
    expect(stub.prompts).toHaveLength(1);
    expect(mirrorUsers(host, sessionId)).toHaveLength(1);
    expect(manager().getLeafId()).not.toBeNull();
  });
});
