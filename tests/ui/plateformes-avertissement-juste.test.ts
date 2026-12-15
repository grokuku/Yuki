/**
 * BANDEAU « Plateformes » — IL NE PARLE QUE D'UNE PLATEFORME RÉELLEMENT ACTIVÉE.
 *
 * ⚠️ DÉFAUT SIGNALÉ (capture utilisateur, 2026-12-15 14:31, bot `yuki`) : la barre
 * latérale des conversations affichait
 *   « Plateformes — Discord est ACTIVÉ mais aucun jeton n'est enregistré : aucune
 *     connexion ne sera ouverte (/bots?b=yuki → Plateformes → « Discussions — Discord ») »
 * alors que RIEN n'était activé pour ce bot.
 *
 * CAUSE (prouvée ici, en deux morceaux) :
 *  ① `ConfigRuntime.valeurBot` faisait retomber une clé de BOT absente de l'overlay
 *    sur le STORE COMMUN `config.json` — l'ancienne source GLOBALE d'avant les
 *    interrupteurs par bot. Un `chat.discord.enabled = on` hérité là s'appliquait donc
 *    à TOUS les bots (« deux sources de vérité pour un même réglage ») ;
 *  ② la barre latérale lit cet interrupteur (`GET /api/bots/<id>/config` → `fields`,
 *    ou `GET /api/chat/status` → `plateformes`) et en déduit le bandeau.
 *
 * Le correctif RETIRE la source globale (`sansRepliCommun` dans le schéma) : la valeur
 * est `overlay du bot` sinon DÉFAUT, jamais le store commun.
 *
 * Ce que ce fichier prouve :
 *  ① bot SANS Discord activé (aucun overlay, valeur globale héritée « on ») ⇒ AUCUNE
 *    bannière (aucune plateforme active) — ⚠️ ÉCHOUE avant le correctif ;
 *  ② bot avec Discord activé ET son jeton ⇒ aucun AVERTISSEMENT « aucun jeton » ;
 *  ③ bot avec Discord activé SANS jeton ⇒ la bannière reste (c'est son rôle) ;
 *  ④ même règle pour Mattermost (les deux interrupteurs sont symétriques).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadEnv } from "../../src/config/env.js";
import { createConfigRuntime, type ConfigRuntime } from "../../src/config/runtime.js";
import { ConfigStore } from "../../src/config/store.js";
import {
  plateformesActives,
  plateformesAvertissements,
} from "../../public/ui/chat-mode.js";
import { etatPlateformesDepuisFaits } from "../../public/ui/plateformes-bot.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Valeur GLOBALE héritée (l'ancienne source) écrite dans le store commun. */
const HERITAGE_GLOBAL = { "chat.discord.enabled": "on", "chat.mattermost.enabled": "on" };

interface Banc {
  /** Runtime du bot `botId`, relu depuis le disque (store commun + SON overlay). */
  runtime: (botId: string) => ConfigRuntime;
  stateDir: string;
}

/**
 * Banc d'essai : un volume `state` neuf, un store COMMUN qui porte encore la valeur
 * GLOBALE d'avant les interrupteurs par bot, et un overlay PAR BOT écrit à la demande.
 */
function banc(overlays: Record<string, Record<string, string>> = {}): Banc {
  const racine = mkdtempSync(join(tmpdir(), "yuki-plateformes-"));
  tempDirs.push(racine);
  const stateDir = join(racine, "state");
  const storePath = join(stateDir, "config.json");
  new ConfigStore(storePath).write(HERITAGE_GLOBAL);
  for (const [botId, valeurs] of Object.entries(overlays)) {
    mkdirSync(join(stateDir, "bots", botId), { recursive: true });
    writeFileSync(
      join(stateDir, "bots", botId, "config.overlay.json"),
      `${JSON.stringify(valeurs, null, 2)}\n`,
      "utf8",
    );
  }
  const runtime = (botId: string): ConfigRuntime =>
    createConfigRuntime({
      env: loadEnv({
        YUKI_MOUNT_STATE: stateDir,
        YUKI_CONFIG_STORE_PATH: storePath,
        YUKI_PI_SYSTEM_PROMPT: join(racine, "light.md"),
        YUKI_PI_HEAVY_SYSTEM_PROMPT: join(racine, "heavy.md"),
      }),
      store: new ConfigStore(storePath),
      botId,
      processEnv: {},
      promptDefaults: { light: "prompt léger", heavy: "prompt lourd" },
    });
  return { runtime, stateDir };
}

/** Champs tels que `GET /api/bots/<id>/config` les rend (valeurs EFFECTIVES). */
function champsDuBot(b: Banc, botId: string): Record<string, { value: unknown; scope: string }> {
  const snapshot = b.runtime(botId).snapshotPour(botId);
  const champs: Record<string, { value: unknown; scope: string }> = {};
  for (const [chemin, champ] of Object.entries(snapshot.fields)) {
    if (champ !== null && typeof champ === "object" && "value" in champ) {
      champs[chemin] = { value: champ.value, scope: champ.scope };
    }
  }
  return champs;
}

/** Forme de l'état par bot (les modules d'interface sont du JS non typé). */
interface VuePlateforme {
  active: boolean;
  jetonEnregistre: boolean | null;
  plateforme: { etat: string; raison: string };
}
interface EtatPlateformes {
  bot: string;
  plateformes: Record<string, boolean>;
  mattermost: VuePlateforme;
  discord: VuePlateforme;
}

/** État du bot AFFICHÉ tel que la barre latérale le construit (aucune connexion en direct). */
function etatDuBot(b: Banc, botId: string, noms: string[]): EtatPlateformes {
  return etatPlateformesDepuisFaits({
    botId,
    botDuRun: "yuki",
    champs: champsDuBot(b, botId),
    noms,
    coffreConfigure: true,
  }) as unknown as EtatPlateformes;
}

describe("① bot SANS plateforme activée ⇒ AUCUNE bannière (même si la valeur globale dit « on »)", () => {
  it("`chat.discord.enabled` hérité du store commun n'est PAS lu pour ce bot", () => {
    const b = banc();
    const runtime = b.runtime("kohai");
    // ⚠️ AVANT le correctif : « on » (repli sur le store commun) ⇒ bannière mensongère.
    expect(runtime.getString("chat.discord.enabled")).toBe("off");
    expect(runtime.getString("chat.mattermost.enabled")).toBe("off");
    // L'origine n'est pas « store » : la valeur affichée est bien le DÉFAUT.
    expect(runtime.originOf("chat.discord.enabled")).toBe("default");
    expect(runtime.snapshotPour("kohai").fields["chat.discord.enabled"]).toMatchObject({
      value: "off",
      origin: "default",
    });
  });

  it("aucune plateforme active ⇒ `plateformesAvertissements` ne dit RIEN", () => {
    const b = banc();
    const etat = etatDuBot(b, "kohai", ["YUKI_CHAT_KOHAI__DISCORD"]);
    expect(plateformesActives(etat)).toEqual([]);
    const phrases = plateformesAvertissements(etat, { botId: "kohai" }).join(" ");
    expect(phrases).not.toContain("est ACTIVÉ");
    expect(phrases).not.toContain("aucun jeton n'est enregistré");
    expect(phrases).not.toContain("aucune connexion ne sera ouverte");
  });

  it("un interrupteur EXPLICITEMENT éteint pour le bot reste éteint", () => {
    const b = banc({
      logora: { "chat.discord.enabled": "off", "chat.mattermost.enabled": "off" },
    });
    const etat = etatDuBot(b, "logora", []);
    expect(plateformesActives(etat)).toEqual([]);
    expect(plateformesAvertissements(etat, { botId: "logora" })).toEqual([]);
  });
});

describe("② bot avec Discord activé ET jeton ⇒ aucun avertissement « aucun jeton »", () => {
  it("l'interrupteur du bot prime et son jeton est trouvé sous SON nom", () => {
    const b = banc({ granolaf: { "chat.discord.enabled": "on" } });
    const etat = etatDuBot(b, "granolaf", ["YUKI_CHAT_GRANOLAF__DISCORD"]);
    expect(plateformesActives(etat)).toEqual(["discord"]);
    expect(etat.discord.jetonEnregistre).toBe(true);
    const phrases = plateformesAvertissements(etat, { botId: "granolaf" }).join(" ");
    expect(phrases).toContain("son jeton est enregistré");
    expect(phrases).not.toContain("aucun jeton n'est enregistré");
    expect(phrases).not.toContain("aucune connexion ne sera ouverte");
  });
});

describe("③ bot avec Discord activé SANS jeton ⇒ la bannière reste (c'est son rôle)", () => {
  it("l'avertissement nomme le jeton manquant et le chemin du bot affiché", () => {
    const b = banc({ granolaf: { "chat.discord.enabled": "on" } });
    const etat = etatDuBot(b, "granolaf", ["YUKI_CHAT_YUKI__MATTERMOST"]);
    expect(plateformesActives(etat)).toEqual(["discord"]);
    expect(etat.discord.jetonEnregistre).toBe(false);
    const phrases = plateformesAvertissements(etat, { botId: "granolaf" }).join(" ");
    expect(phrases).toContain("aucun jeton n'est enregistré");
    expect(phrases).toContain("aucune connexion ne sera ouverte");
    expect(phrases).toContain("/bots?b=granolaf → Plateformes → « Discussions — Discord »");
  });
});

describe("④ Mattermost suit la MÊME règle (aucun privilège de plateforme)", () => {
  it("valeur globale héritée ignorée, interrupteur du bot respecté", () => {
    const b = banc({ kohai: { "chat.mattermost.enabled": "on" } });
    const sansRien = etatDuBot(b, "logora", []);
    expect(plateformesActives(sansRien)).toEqual([]);
    const actif = etatDuBot(b, "kohai", []);
    expect(plateformesActives(actif)).toEqual(["mattermost"]);
    const phrases = plateformesAvertissements(actif, { botId: "kohai" }).join(" ");
    expect(phrases).toContain("Mattermost est ACTIVÉ mais aucun jeton n'est enregistré");
  });
});

describe("⑤ l'interrupteur du bot de la pile est ÉDITABLE (règle : tout réglage dans l'UI)", () => {
  it("le panneau du bot de la pile rend l'interrupteur et écrit sur `/api/bots/<id>/config`", () => {
    const source = readFileSync(
      join(process.cwd(), "public", "ui", "chat-panel.js"),
      "utf8",
    );
    // Le bouton existe (id stable, état lisible par `aria-pressed`).
    expect(source).toContain("id: `chat-${platform}-enabled`");
    // Il écrit la clé `scope: bot` sur la route DU BOT, jamais sur `/api/config`.
    expect(source).toContain("cheminConfigBot(botCible)");
    expect(source).toContain("chat.${platform}.enabled");
    expect(source).toContain('actif ? "off" : "on"');
    expect(source).not.toContain('"/api/config"');
    // Et son état vient du serveur (`plateformes.<p>`), jamais d'une supposition.
    expect(source).toContain("shared.state?.plateformes?.[platform]");
  });
});
