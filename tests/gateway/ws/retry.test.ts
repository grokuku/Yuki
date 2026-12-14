/**
 * TRAME `retry` — RELANCE du dernier message utilisateur (bouton « Réessayer »
 * de la carte d'erreur).
 *
 * ⚠️ Ce que ce fichier verrouille au niveau du TRANSPORT :
 *  - la trame est ACCEPTÉE par le protocole (aucun champ requis : elle porte sur
 *    la conversation focalisée, comme `abort`) et elle n'ouvre RIEN d'elle-même :
 *    aucun `run_started` ne part sans que le host ait accepté ;
 *  - un host qui ne sait pas relancer (double de test, serveur ancien) produit un
 *    refus EXPLICITE `retry_unavailable` : le client a déjà retiré la carte et sa
 *    bulle, donc un silence laisserait un clic sans effet visible.
 *
 * Le comportement FIN (retour en arrière de la session, absence de doublon) est
 * couvert par `tests/pi/sdk-host-retry.test.ts`, sur le VRAI host.
 */

import { afterEach, describe, expect, it } from "vitest";

import { startHarness, TestClient, type Harness } from "./harness.js";

let harness: Harness | undefined;
let client: TestClient | undefined;

afterEach(async () => {
  await client?.close();
  await harness?.close();
  client = undefined;
  harness = undefined;
});

async function connect(h: Harness): Promise<TestClient> {
  const c = await TestClient.connect(h.url);
  c.send({ type: "hello" });
  await c.waitFor((frame) => frame.type === "welcome");
  await c.waitFor((frame) => frame.type === "snapshot");
  return c;
}

describe("trame `retry` (relance du dernier message)", () => {
  it("un host sans relance refuse EXPLICITEMENT (`retry_unavailable`) sans lancer de tour", async () => {
    harness = await startHarness();
    client = await connect(harness);

    client.send({ type: "retry" });
    const refus = await client.waitFor(
      (frame) => frame.type === "error" && frame.code === "retry_unavailable",
    );
    expect(refus.type === "error" && refus.message.length > 0).toBe(true);
    // ⚠️ Aucun tour n'a été ouvert : un `run_started` après un refus ferait
    // croire à une relance qui n'a pas eu lieu.
    expect(client.frames.some((frame) => frame.type === "run_started")).toBe(false);
  });
});
