/**
 * Panneau « MCP » de la page d'un bot (`/bots?b=<id>`) — **LOTS 2 à 4**.
 *
 * Il rend les SERVEURS MCP déclarés par CE bot (`mcp.serveurs`, portée `bot`,
 * `src/config/schema.ts`), leur JETON (écrit au COFFRE sous
 * `YUKI_MCP_<BOT>__<SERVEUR>`, jamais dans `config.json`, jamais réaffiché),
 * la CASE de la capacité `mcp` (la seule qui autorise les outils `mcp_*`),
 * l'ÉTAT de la découverte par serveur et un bouton « Tester » qui fonctionne.
 *
 * Routes utilisées (toutes same-origin, gardées par `X-Yuki-Config: 1`) :
 *   GET    /api/bots/<id>/config   → `mcp.serveurs` (chaîne JSON canonique)
 *   PUT    /api/bots/<id>/config   → { "mcp.serveurs": "<json>" }
 *   PATCH  /api/bots/<id>          → { capacites: [...] }  (la capacité `mcp`)
 *   GET    /api/bots/<id>/mcp      → ÉTAT par serveur (découverte AU DÉMARRAGE)
 *   POST   /api/bots/<id>/mcp/test → TEST d'un serveur (corps { nom })
 *   GET    /api/secrets            → noms présents (jamais les valeurs)
 *   POST   /api/secrets            → { name: YUKI_MCP_<BOT>__<SERVEUR>, value }
 *   DELETE /api/secrets/<nom>      → efface le jeton
 *
 * ⚠️ LOT 4 : le bouton « Tester » ÉMET une requête — vers le GATEWAY, qui seul
 * parle au serveur MCP (`POST /api/bots/<id>/mcp/test`). Le panneau, lui, ne
 * parle JAMAIS directement à un serveur MCP et ne voit JAMAIS le jeton : le
 * serveur Yuki le lit au coffre, l'utilise et ne le renvoie pas.
 *
 * ⚠️ CE QUE CE PANNEAU NE FAIT TOUJOURS PAS : la découverte des outils reste
 * AU DÉMARRAGE (`src/mcp/preparation.ts`) et l'allowlist est FIGÉE. Un test
 * réussi le DIT : les outils ne seront utilisés qu'après un redémarrage. Il
 * n'y a donc AUCUN bouton « réessayer la découverte » — et l'écran dit pourquoi.
 *
 * ⚠️ CSP STRICTE (`default-src 'none'`, `style-src 'self'`) : aucune injection de
 * markup, aucun attribut de style en ligne, aucune confirmation native — le DOM
 * est construit avec `createElement`/`textContent`, et les confirmations passent
 * par la modale de la brique (`HolafModal.confirm`).
 */

import { BOT_WRITE_HEADERS, cheminConfigBot } from "./bots-api.js";
import { nomSecretMcpBot } from "./jetons-mcp-bot.js";

/** En-têtes de LECTURE des routes gardées (mêmes que la page `/config`). */
const READ_HEADERS = { accept: "application/json", "x-yuki-config": "1" };

/** Clé de configuration qui porte les serveurs MCP d'un bot. */
export const CLE_SERVEURS_MCP = "mcp.serveurs";

/** Nom de la capacité qui ouvre les outils MCP (`CAPACITES_BOT`, registre serveur). */
export const CAPACITE_MCP = "mcp";

/**
 * Phrase du bouton « Tester » — dite AUSSI à l'écran, pas seulement au clic.
 *
 * ⚠️ LOT 4 : le test interroge VRAIMENT le serveur (via le gateway), mais il ne
 * change rien à la liste d'outils du bot : elle reste figée au démarrage.
 */
export const TEXTE_TEST_MCP =
  "« Tester » interroge le serveur MCP depuis le gateway (initialize + tools/list), " +
  "avec le jeton du coffre — le jeton n'est jamais renvoyé ni affiché. Un test réussi " +
  "ne change pas les outils du bot : la liste est figée au démarrage, elle n'est " +
  "reprise qu'après un redémarrage du gateway.";

/**
 * Phrase de la section « état » : POURQUOI il n'y a pas de bouton « réessayer la
 * découverte » (l'allowlist du bot est figée à l'ouverture de sa session).
 */
export const TEXTE_ETAT_MCP =
  "Il n'y a pas de « réessayer la découverte » : la liste des outils d'un bot est " +
  "figée au démarrage du gateway. Corrigez ce qui bloque (URL, jeton, serveur) puis " +
  "redémarrez — le test ci-dessous dit si le serveur répond, sans rien changer à chaud.";

function h(tag, props = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "on" && typeof value === "function") el.addEventListener("click", value);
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

/** Message lisible d'une erreur d'API (le serveur NOMME toujours son refus). */
function apiMessage(error, fallback) {
  const data = error?.data ?? {};
  return data.message ?? data.error ?? error?.message ?? fallback;
}

/** Liste lue depuis une valeur de configuration (JSON canonique ou vide). */
function lireListe(brut) {
  if (typeof brut !== "string" || brut.trim() === "") return [];
  try {
    const parsed = JSON.parse(brut);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === "object")
      .map((item) => ({
        nom: String(item.nom ?? ""),
        url: String(item.url ?? ""),
        // ⚠️ Case « via un agent dédié » : booléen du serveur (`mcp.serveurs`).
        // Toute valeur qui n'est pas `true` vaut « décochée » (défaut du schéma).
        agentDedie: item.agentDedie === true,
      }));
  } catch {
    return [];
  }
}

/**
 * Monte le panneau sur `root`.
 *
 * @param {object} deps
 * @param {HTMLElement} deps.root conteneur (`#mcp-root`).
 * @param {string} deps.botId bot AFFICHÉ (obligatoire : tout ici est PAR BOT).
 * @param {string} [deps.botNom] nom lisible du bot affiché.
 * @param {{ confirm?: Function, alert?: Function }} [deps.HolafModal] modale (brique).
 * @param {(url: string, init?: RequestInit) => Promise<Response>} [deps.fetchImpl] `fetch` injectable (tests).
 */
export function initMcpBotPanel(deps) {
  const root = deps.root;
  if (!root) throw new Error("initMcpBotPanel : racine absente");
  const botId = typeof deps.botId === "string" ? deps.botId : "";
  if (botId === "") throw new Error("initMcpBotPanel : identifiant de bot absent");
  const botNom = typeof deps.botNom === "string" && deps.botNom !== "" ? deps.botNom : botId;
  const modal = deps.HolafModal ?? null;
  const doFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const chemin = cheminConfigBot(botId);

  /** État LU (jamais deviné) : capacités du bot, serveurs, noms du coffre. */
  const etat = {
    capacites: [],
    serveurs: [],
    noms: new Set(),
    coffreConfigure: true,
    /** ⚠️ LOT 4 : état de la découverte AU DÉMARRAGE, par serveur (`GET …/mcp`). */
    mcp: { disponible: false, capacite: null, serveurs: [], message: "" },
    erreur: "",
    statut: "",
  };

  async function request(url, init) {
    const response = await doFetch(url, init);
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (!response.ok) {
      const error = new Error(data?.message ?? `HTTP ${response.status}`);
      error.data = data;
      throw error;
    }
    return data;
  }

  async function report(titre, error) {
    const message = apiMessage(error, "erreur inconnue");
    if (typeof modal?.alert === "function") await modal.alert(titre, message, { okText: "Compris" });
    else etat.statut = `${titre} — ${message}`;
  }

  // ─── En-tête ───────────────────────────────────────────────────────────────
  const titre = h("h2", { class: "config-group__title", text: `Serveurs MCP de ${botNom}` });
  const identite = h("p", {
    class: "config-helper",
    text:
      `Ces réglages appartiennent à « ${botNom} » (identifiant ${botId}) : la liste des ` +
      "serveurs et les jetons sont enregistrés pour ce bot, jamais pour celui de la pile.",
  });

  // ─── ① La CAPACITÉ `mcp` (la seule porte des outils MCP) ──────────────────
  const caseCapacite = h("input", { type: "checkbox", id: "mcp-capacite" });
  const etatCapacite = h("p", { class: "config-helper" });
  const statutCapacite = h("p", { class: "config-helper", role: "status" });
  const sectionCapacite = h("section", { class: "config-group" }, [
    h("div", { class: "config-group__head" }, [
      h("h2", { class: "config-group__title", text: "Capacité MCP" }),
    ]),
    h("div", { class: "config-row" }, [
      h("label", { class: "config-label", for: "mcp-capacite" }, [caseCapacite, " Activer MCP"]),
      h("span", {
        class: "config-helper",
        text:
          "Sans cette case, ce bot n'obtient AUCUN outil des serveurs déclarés ci-dessous — " +
          "même si un serveur est enregistré.",
      }),
    ]),
    etatCapacite,
    statutCapacite,
    h("p", {
      class: "config-helper",
      text:
        "C'est la même capacité que la case « Serveurs MCP » de l'onglet « Général » " +
        "(même réglage, écrit au même endroit) : la cocher ici la coche là-bas.",
    }),
  ]);

  function capacitesSansMcp() {
    return etat.capacites.filter((capacite) => capacite !== CAPACITE_MCP);
  }

  caseCapacite.addEventListener("change", () => {
    void (async () => {
      const actif = caseCapacite.checked === true;
      const demandees = actif
        ? [...capacitesSansMcp(), CAPACITE_MCP]
        : capacitesSansMcp();
      caseCapacite.disabled = true;
      statutCapacite.textContent = "Enregistrement…";
      try {
        const reponse = await request(`/api/bots/${encodeURIComponent(botId)}`, {
          method: "PATCH",
          headers: BOT_WRITE_HEADERS,
          body: JSON.stringify({ capacites: demandees }),
        });
        const lues = reponse?.bot?.capacites;
        if (Array.isArray(lues)) etat.capacites = [...lues];
        statutCapacite.textContent =
          reponse?.rechargementRequis === true
            ? "Enregistré. Ce bot a lu ses capacités à son démarrage : redémarrez le " +
              "gateway pour qu'il applique celle-ci."
            : actif
              ? "MCP activé pour ce bot."
              : "MCP désactivé pour ce bot.";
        await refresh();
      } catch (error) {
        // ⚠️ Échec ⇒ la case reprend l'état RÉEL (aucune case qui mente).
        caseCapacite.checked = etat.capacites.includes(CAPACITE_MCP);
        statutCapacite.textContent = "";
        await report("Capacité MCP non enregistrée", error);
      } finally {
        caseCapacite.disabled = false;
        render();
      }
    })();
  });

  // ─── ② Serveurs déclarés + jeton + ✕ ─────────────────────────────────────
  const listeServeurs = h("div", { class: "mcp-serveurs" });
  const statutListe = h("p", { class: "config-helper", role: "status" });

  /** Une ligne par serveur déclaré : nom, URL, jeton (masqué), ✕, supprimer. */
  function ligneServeur(serveur) {
    const nom = serveur.nom;
    const nomSecret = nomSecretMcpBot(botId, nom);
    const urlInput = h("input", {
      class: "config-input",
      type: "url",
      id: `mcp-url-${nom}`,
      autocomplete: "off",
      spellcheck: "false",
      placeholder: "https://serveur-mcp.exemple.fr/mcp",
      "aria-label": `URL du serveur MCP ${nom}`,
    });
    urlInput.value = serveur.url;
    const jetonInput = h("input", {
      class: "config-input",
      type: "password",
      id: `mcp-jeton-${nom}`,
      autocomplete: "new-password",
      spellcheck: "false",
      placeholder: "jeton du serveur (jamais réaffiché)",
      "aria-label": `Jeton du serveur MCP ${nom}`,
    });
    const jetonEtat = h("p", { class: "config-helper" });
    // ⚠️ TROIS états, jamais deux : un coffre verrouillé ne permet PAS d'affirmer
    // « aucun jeton » (le panneau le dirait à tort).
    jetonEtat.textContent = !etat.coffreConfigure
      ? "Coffre verrouillé : aucun jeton ne peut être lu ni enregistré " +
        "(la clé maître YUKI_VAULT_KEY manque)."
      : etat.noms.has(nomSecret)
        ? `Jeton enregistré au coffre sous « ${nomSecret} » (il n'est jamais réaffiché).`
        : `Aucun jeton pour ce serveur : nom du coffre ${nomSecret}.`;

    // ── CASE « VIA UN AGENT DÉDIÉ » (par serveur, `mcp.serveurs[].agentDedie`) ──
    // ⚠️ ÉCRITE DANS LA CONFIG DU BOT (`PUT /api/bots/<id>/config`), jamais dans
    // `/api/config` : c'est une dimension PAR SERVEUR d'UN bot.
    const idAgent = `mcp-agent-${nom}`;
    const caseAgent = h("input", { type: "checkbox", id: idAgent });
    caseAgent.checked = serveur.agentDedie === true;
    const etatAgent = h("p", { class: "config-helper" });
    etatAgent.textContent = caseAgent.checked
      ? `Agent dédié ACTIF : ${botNom} ne verra que l'outil unique ` +
        `agent_mcp_${nom}, et les outils du serveur seront utilisés par un ` +
        "sous-agent (son propre contexte)."
      : `Agent dédié inactif : ${botNom} voit directement les outils du serveur ` +
        "(mcp_<serveur>_<outil>).";
    caseAgent.addEventListener("change", () => {
      void (async () => {
        const actif = caseAgent.checked === true;
        caseAgent.disabled = true;
        statutListe.textContent = "Enregistrement…";
        try {
          const suivante = etat.serveurs.map((entree) =>
            entree.nom === nom
              ? { nom: entree.nom, url: entree.url, agentDedie: actif }
              : entree,
          );
          await ecrireServeurs(suivante);
          statutListe.textContent =
            `Serveur « ${nom} » : agent dédié ${actif ? "activé" : "désactivé"}. ` +
            "La liste des outils d'un bot est figée au démarrage : redémarrez le " +
            "gateway pour que ce réglage prenne effet.";
          await refresh();
        } catch (error) {
          // ⚠️ Échec ⇒ la case reprend l'état RÉEL (aucune case qui mente).
          caseAgent.checked = !actif;
          statutListe.textContent = "";
          await report("Agent dédié non enregistré", error);
        } finally {
          caseAgent.disabled = false;
          render();
        }
      })();
    });

    const enregistrerUrl = h("button", {
      class: "button button--small",
      type: "button",
      text: "Enregistrer l'URL",
    });
    enregistrerUrl.addEventListener("click", () => {
      void (async () => {
        const url = urlInput.value.trim();
        statutListe.textContent = "Enregistrement…";
        enregistrerUrl.disabled = true;
        try {
          const suivante = etat.serveurs.map((entree) =>
            entree.nom === nom
              ? { nom: entree.nom, url, agentDedie: entree.agentDedie === true }
              : entree,
          );
          await ecrireServeurs(suivante);
          statutListe.textContent =
            `URL du serveur « ${nom} » enregistrée. Ses outils seront découverts au ` +
            "prochain démarrage du gateway.";
          await refresh();
        } catch (error) {
          statutListe.textContent = "";
          await report("URL non enregistrée", error);
        } finally {
          enregistrerUrl.disabled = false;
        }
      })();
    });

    const enregistrerJeton = h("button", {
      class: "button button--small",
      type: "button",
      text: "Enregistrer le jeton",
    });
    enregistrerJeton.addEventListener("click", () => {
      void (async () => {
        const jeton = jetonInput.value.trim();
        if (jeton === "") {
          jetonEtat.textContent =
            "Collez d'abord le jeton de ce serveur (il est chiffré dans le coffre).";
          return;
        }
        enregistrerJeton.disabled = true;
        statutListe.textContent = "Enregistrement…";
        try {
          await request("/api/secrets", {
            method: "POST",
            headers: BOT_WRITE_HEADERS,
            body: JSON.stringify({
              name: nomSecret,
              value: jeton,
              label: `Jeton du serveur MCP ${nom} du bot ${botId}`,
            }),
          });
          // ⚠️ Le champ est vidé IMMÉDIATEMENT : le jeton ne reste pas dans le DOM.
          jetonInput.value = "";
          statutListe.textContent = `Jeton enregistré sous « ${nomSecret} » : il ne sera plus jamais affiché.`;
          await refresh();
        } catch (error) {
          statutListe.textContent = "";
          await report("Jeton non enregistré", error);
        } finally {
          enregistrerJeton.disabled = false;
        }
      })();
    });

    const effacerJeton = h("button", {
      class: "button button--danger button--small",
      type: "button",
      id: `mcp-jeton-effacer-${nom}`,
      "aria-label": `Effacer le jeton du serveur MCP ${nom}`,
      text: "✕",
    });
    effacerJeton.addEventListener("click", () => {
      void (async () => {
        const confirme =
          typeof modal?.confirm === "function"
            ? await modal.confirm(
                "Effacer le jeton",
                `Effacer le jeton du serveur « ${nom} » (secret « ${nomSecret} ») ? ` +
                  "Le serveur restera déclaré, mais sans jeton.",
                { confirmText: "Effacer", danger: true },
              )
            : true;
        if (!confirme) return;
        effacerJeton.disabled = true;
        statutListe.textContent = "Suppression…";
        try {
          await request(`/api/secrets/${encodeURIComponent(nomSecret)}`, {
            method: "DELETE",
            headers: BOT_WRITE_HEADERS,
          });
          statutListe.textContent = `Jeton « ${nomSecret} » effacé.`;
          await refresh();
        } catch (error) {
          statutListe.textContent = "";
          await report("Jeton non effacé", error);
        } finally {
          effacerJeton.disabled = false;
        }
      })();
    });

    const supprimer = h("button", {
      class: "button button--ghost button--small",
      type: "button",
      text: "Retirer ce serveur",
    });
    supprimer.addEventListener("click", () => {
      void (async () => {
        const confirme =
          typeof modal?.confirm === "function"
            ? await modal.confirm(
                "Retirer le serveur",
                `Retirer « ${nom} » de la liste des serveurs MCP de ${botNom} ? ` +
                  `Son jeton au coffre (« ${nomSecret} ») n'est PAS effacé.`,
                { confirmText: "Retirer", danger: true },
              )
            : true;
        if (!confirme) return;
        supprimer.disabled = true;
        statutListe.textContent = "Enregistrement…";
        try {
          await ecrireServeurs(etat.serveurs.filter((entree) => entree.nom !== nom));
          statutListe.textContent = `Serveur « ${nom} » retiré de la liste.`;
          await refresh();
        } catch (error) {
          statutListe.textContent = "";
          await report("Serveur non retiré", error);
        } finally {
          supprimer.disabled = false;
        }
      })();
    });

    return h("div", { class: "mcp-serveur config-group", id: `mcp-serveur-${nom}` }, [
      h("h3", { class: "config-group__title", text: nom }),
      h("p", { class: "config-helper", text: `Jeton au coffre : ${nomSecret}` }),
      h("div", { class: "config-row" }, [
        h("label", { class: "config-label", for: `mcp-url-${nom}`, text: "URL du serveur" }),
        urlInput,
      ]),
      h("div", { class: "config-actions" }, [enregistrerUrl]),
      h("div", { class: "config-row" }, [
        h("label", { class: "config-label", for: `mcp-jeton-${nom}`, text: "Jeton" }),
        jetonInput,
        enregistrerJeton,
        effacerJeton,
      ]),
      jetonEtat,
      h("div", { class: "config-row" }, [
        h("label", { class: "config-label", for: idAgent }, [
          caseAgent,
          " Confier ce serveur à un agent dédié",
        ]),
      ]),
      etatAgent,
      h("p", {
        class: "config-helper",
        text:
          "Case cochée : le bot ne voit qu'UN outil pour ce serveur " +
          "(agent_mcp_<serveur>) qui prend une demande en langage naturel ; les " +
          "outils du serveur sont alors utilisés par un sous-agent, dans son propre " +
          "contexte — ils n'encombrent plus le prompt du bot. Case décochée : le bot " +
          "voit directement les outils du serveur (mcp_<serveur>_<outil>). Dans les " +
          "deux cas, la capacité MCP reste nécessaire, et le changement ne prend " +
          "effet qu'après un redémarrage du gateway.",
      }),
      h("div", { class: "config-actions" }, [supprimer]),
    ]);
  }

  /** Écrit la LISTE ENTIÈRE (`mcp.serveurs`) : le serveur valide et normalise. */
  async function ecrireServeurs(serveurs) {
    await request(chemin, {
      method: "PUT",
      headers: BOT_WRITE_HEADERS,
      body: JSON.stringify({
        [CLE_SERVEURS_MCP]: JSON.stringify(
          serveurs.map((s) => ({
            nom: s.nom,
            url: s.url,
            agentDedie: s.agentDedie === true,
          })),
        ),
      }),
    });
  }

  // ─── ③ Ajouter un serveur (nom + URL) ─────────────────────────────────────
  const nomInput = h("input", {
    class: "config-input",
    type: "text",
    id: "mcp-nouveau-nom",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "comfyui",
    "aria-label": "Nom du nouveau serveur MCP",
  });
  const nouvelleUrl = h("input", {
    class: "config-input",
    type: "url",
    id: "mcp-nouvelle-url",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "https://serveur-mcp.exemple.fr/mcp",
    "aria-label": "URL du nouveau serveur MCP",
  });
  const statutAjout = h("p", { class: "config-helper", role: "status" });
  const ajouter = h("button", {
    class: "button button--primary button--small",
    type: "button",
    text: "Ajouter le serveur",
  });
  ajouter.addEventListener("click", () => {
    void (async () => {
      const nom = nomInput.value.trim();
      const url = nouvelleUrl.value.trim();
      // ⚠️ La validation qui COMPTE est côté serveur (`identifiant`, `httpUrl`,
      // unicité) : ces refus-ci ne sont qu'un confort, un PUT direct les contourne.
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(nom)) {
        statutAjout.textContent =
          "Le nom doit être un identifiant : minuscules, chiffres et tirets " +
          "(par exemple comfyui ou comfy-ui).";
        return;
      }
      if (etat.serveurs.some((serveur) => serveur.nom === nom)) {
        statutAjout.textContent = `Un serveur nommé « ${nom} » est déjà déclaré pour ce bot.`;
        return;
      }
      if (!/^https?:\/\/[^\s/]+/.test(url)) {
        statutAjout.textContent =
          "L'URL doit être complète et commencer par http:// ou https:// " +
          "(par exemple https://serveur-mcp.exemple.fr/mcp).";
        return;
      }
      ajouter.disabled = true;
      statutAjout.textContent = "Enregistrement…";
      try {
        await ecrireServeurs([...etat.serveurs, { nom, url, agentDedie: false }]);
        nomInput.value = "";
        nouvelleUrl.value = "";
        statutAjout.textContent = `Serveur « ${nom} » ajouté. Enregistrez maintenant son jeton.`;
        await refresh();
      } catch (error) {
        statutAjout.textContent = "";
        await report("Serveur non ajouté", error);
      } finally {
        ajouter.disabled = false;
      }
    })();
  });

  const sectionServeurs = h("section", { class: "config-group" }, [
    h("div", { class: "config-group__head" }, [
      h("h2", { class: "config-group__title", text: "Serveurs déclarés" }),
    ]),
    h("p", {
      class: "config-helper",
      text:
        "Un serveur = un NOM (identifiant, unique pour ce bot) et une URL http(s). Le " +
        "jeton d'accès n'est jamais écrit ici : il va au coffre, sous le nom propre à ce bot.",
    }),
    listeServeurs,
    statutListe,
    h("div", { class: "config-row" }, [
      h("label", { class: "config-label", for: "mcp-nouveau-nom", text: "Nom" }),
      nomInput,
    ]),
    h("div", { class: "config-row" }, [
      h("label", { class: "config-label", for: "mcp-nouvelle-url", text: "URL" }),
      nouvelleUrl,
    ]),
    h("div", { class: "config-actions" }, [ajouter]),
    statutAjout,
  ]);

  // ─── ③ bis ÉTAT de la découverte (au démarrage) ───────────────────────────
  const listeEtats = h("div", { class: "mcp-etats" });
  const sectionEtat = h("section", { class: "config-group" }, [
    h("div", { class: "config-group__head" }, [
      h("h2", {
        class: "config-group__title",
        text: "État des serveurs (découverte au démarrage)",
      }),
    ]),
    h("p", {
      class: "config-helper",
      text:
        "Ce que le bot a RÉELLEMENT obtenu au démarrage du gateway : serveurs joignables " +
        "et outils annoncés, ou cause de l'échec.",
    }),
    listeEtats,
    h("p", { class: "config-helper", text: TEXTE_ETAT_MCP }),
  ]);

  /** Une ligne d'ÉTAT : joignable + nombre d'outils, ou cause de l'échec. */
  function ligneEtat(serveur) {
    const nom = String(serveur.nom ?? "");
    const suivi = etat.mcp.serveurs.find((entree) => String(entree?.nom ?? "") === nom);
    const enfants = [h("h3", { class: "config-group__title", text: nom })];
    if (!etat.mcp.disponible) {
      enfants.push(
        h("p", {
          class: "config-helper",
          text: `État indisponible : ${etat.mcp.message || "cette instance ne suit pas la découverte MCP"}.`,
        }),
      );
    } else if (suivi === undefined) {
      enfants.push(
        h("p", {
          class: "config-helper",
          text:
            "Aucun état pour ce serveur : il n'était pas déclaré au démarrage du " +
            "gateway. Redémarrez pour qu'il soit découvert.",
        }),
      );
    } else if (suivi.ok === true) {
      const outils = Array.isArray(suivi.outils) ? suivi.outils.map(String) : [];
      enfants.push(
        h("p", {
          class: "config-helper",
          text:
            `Joignable — ${outils.length} outil(s)` +
            (outils.length > 0 ? ` : ${outils.join(", ")}` : " (aucun outil annoncé)."),
        }),
      );
      // ⚠️ Un serveur confié à un agent dédié garde ses N outils côté serveur :
      // ils ne sont PAS exposés au bot, l'écran doit le dire.
      if (suivi.agentDedie === true) {
        enfants.push(
          h("p", {
            class: "config-helper",
            text:
              "Agent dédié : ce bot ne voit que l'outil unique agent_mcp_<serveur> ; " +
              "les outils ci-dessus sont utilisés dans le contexte du sous-agent.",
          }),
        );
      }
    } else {
      const code = typeof suivi.code === "string" && suivi.code !== "" ? ` (${suivi.code})` : "";
      enfants.push(
        h("p", {
          class: "config-error",
          text: `Échec${code} : ${String(suivi.erreur ?? "cause inconnue")}`,
        }),
      );
    }
    return h("div", { class: "mcp-etat", id: `mcp-etat-${nom}` }, enfants);
  }

  function renderEtats() {
    const lignes = etat.serveurs.map((serveur) => ligneEtat(serveur));
    if (etat.mcp.disponible && etat.mcp.capacite === false) {
      lignes.push(
        h("p", {
          class: "config-error",
          text:
            "Capacité MCP INACTIVE : même si un serveur répond, ce bot n'obtient aucun " +
            "outil mcp_*.",
        }),
      );
    }
    if (lignes.length === 0) {
      lignes.push(
        h("p", { class: "config-helper", text: "Aucun serveur MCP déclaré pour ce bot." }),
      );
    }
    listeEtats.replaceChildren(...lignes);
  }

  // ─── ④ Tester (LOT 4 : le test interroge VRAIMENT le serveur) ─────────────
  const listeTests = h("div", { class: "mcp-tests" });
  const sectionTest = h("section", { class: "config-group" }, [
    h("div", { class: "config-group__head" }, [
      h("h2", { class: "config-group__title", text: "Tester un serveur" }),
    ]),
    h("p", { class: "config-helper", text: TEXTE_TEST_MCP }),
    listeTests,
  ]);

  /** Texte LISIBLE d'un résultat de test (jamais de code nu, jamais de jeton). */
  function texteResultatTest(data) {
    const nombre = typeof data?.nombre === "number" ? data.nombre : 0;
    const outils = Array.isArray(data?.outils) ? data.outils.map(String) : [];
    const code = typeof data?.code === "string" && data.code !== "" ? ` (${data.code})` : "";
    const erreur = typeof data?.erreur === "string" && data.erreur !== "" ? data.erreur : "";
    if (data?.ok === true) {
      return (
        `Serveur joignable : ${nombre} outil(s)` +
        (outils.length > 0 ? ` — ${outils.join(", ")}` : "") +
        ". Ces outils ne seront utilisés par le bot qu'après un REDÉMARRAGE du gateway " +
        "(la liste est figée au démarrage)."
      );
    }
    if (data?.joignable === true) {
      return (
        `Serveur joignable, mais liste d'outils impossible${code} : ` +
        `${erreur !== "" ? erreur : "cause inconnue"}.`
      );
    }
    return `Serveur injoignable${code} : ${erreur !== "" ? erreur : "cause inconnue"}.`;
  }

  function ligneTest(serveur) {
    const nom = String(serveur.nom ?? "");
    const bouton = h("button", {
      class: "button button--small",
      type: "button",
      id: `mcp-tester-${nom}`,
      text: "Tester",
    });
    const sortie = h("p", {
      class: "config-helper",
      role: "status",
      id: `mcp-test-resultat-${nom}`,
    });
    bouton.addEventListener("click", () => {
      void (async () => {
        bouton.disabled = true;
        sortie.textContent = "Test en cours…";
        try {
          // ⚠️ Seul le NOM part : l'URL testée est celle qui est DÉCLARÉE pour ce
          // bot, et le jeton est lu par le gateway dans le coffre (jamais ici).
          const data = await request(`/api/bots/${encodeURIComponent(botId)}/mcp/test`, {
            method: "POST",
            headers: BOT_WRITE_HEADERS,
            body: JSON.stringify({ nom }),
          });
          sortie.textContent = texteResultatTest(data);
        } catch (error) {
          // ⚠️ Serveur injoignable, route absente, réseau coupé : message LISIBLE,
          // aucun crash, et le bouton redevient utilisable.
          sortie.textContent = `Test impossible : ${apiMessage(error, "erreur inconnue")}`;
        } finally {
          bouton.disabled = false;
        }
      })();
    });
    return h("div", { class: "mcp-test", id: `mcp-test-${nom}` }, [
      h("h3", { class: "config-group__title", text: nom }),
      h("p", { class: "config-helper", text: String(serveur.url ?? "") }),
      h("div", { class: "config-actions" }, [bouton]),
      sortie,
    ]);
  }

  function renderTests() {
    const lignes = etat.serveurs.map((serveur) => ligneTest(serveur));
    if (lignes.length === 0) {
      lignes.push(
        h("p", {
          class: "config-helper",
          text: "Aucun serveur déclaré : ajoutez-en un pour pouvoir le tester.",
        }),
      );
    }
    listeTests.replaceChildren(...lignes);
  }

  const erreurLecture = h("p", { class: "config-error" });
  erreurLecture.hidden = true;

  const limites = h("p", {
    class: "config-helper",
    text:
      "Les outils d'un serveur sont découverts AU DÉMARRAGE du gateway : déclarer un " +
      "serveur ou changer son URL n'ouvre ses outils qu'après un redémarrage. Un bot " +
      "sans la capacité MCP n'en obtient aucun dans tous les cas.",
  });

  function renderServeurs() {
    listeServeurs.replaceChildren(
      ...(etat.serveurs.length === 0
        ? [
            h("p", {
              class: "config-helper",
              text: "Aucun serveur MCP déclaré pour ce bot.",
            }),
          ]
        : etat.serveurs.map((serveur) => ligneServeur(serveur))),
    );
  }

  function render() {
    caseCapacite.checked = etat.capacites.includes(CAPACITE_MCP);
    etatCapacite.textContent = caseCapacite.checked
      ? "Capacité MCP ACTIVE : les outils des serveurs déclarés (nommés mcp_<serveur>_<outil>) " +
        "sont découverts au démarrage du gateway."
      : "Capacité MCP inactive : aucun outil mcp_* ne sera autorisé pour ce bot.";
    const messages = [etat.erreur, etat.statut].filter((texte) => texte !== "");
    erreurLecture.hidden = messages.length === 0;
    erreurLecture.textContent = messages.join(" · ");
    renderServeurs();
    renderEtats();
    renderTests();
  }

  async function refresh() {
    const erreurs = [];
    try {
      const config = await request(chemin, { headers: READ_HEADERS, cache: "no-store" });
      const champs = config?.fields ?? {};
      etat.serveurs = lireListe(champs[CLE_SERVEURS_MCP]?.value);
    } catch (error) {
      erreurs.push(`configuration de ce bot illisible : ${apiMessage(error, "erreur inconnue")}`);
    }
    try {
      const liste = await request("/api/bots", { headers: READ_HEADERS, cache: "no-store" });
      const bots = Array.isArray(liste?.bots) ? liste.bots : [];
      const trouve = bots.find((bot) => bot?.id === botId);
      etat.capacites = Array.isArray(trouve?.capacites) ? [...trouve.capacites] : [];
    } catch (error) {
      erreurs.push(`capacités de ce bot illisibles : ${apiMessage(error, "erreur inconnue")}`);
    }
    try {
      const secrets = await request("/api/secrets", { headers: READ_HEADERS, cache: "no-store" });
      etat.coffreConfigure = secrets?.configured !== false;
      const entrees = Array.isArray(secrets?.entries) ? secrets.entries : [];
      etat.noms = new Set(
        entrees.map((entree) => String(entree?.name ?? "")).filter((nom) => nom !== ""),
      );
    } catch (error) {
      etat.coffreConfigure = false;
      erreurs.push(`coffre illisible : ${apiMessage(error, "erreur inconnue")}`);
    }
    // ⚠️ ÉTAT de la découverte MCP (lot 4) : LECTURE SEULE, aucun appel réseau
    // vers un serveur MCP. Un 409 (`mcp_etat_indisponible`) n'est pas une panne
    // du panneau : il est affiché tel quel, avec son message.
    try {
      const reponse = await doFetch(`/api/bots/${encodeURIComponent(botId)}/mcp`, {
        headers: READ_HEADERS,
        cache: "no-store",
      });
      let data = {};
      try {
        data = await reponse.json();
      } catch {
        data = {};
      }
      if (!reponse.ok) {
        etat.mcp = {
          disponible: false,
          capacite: null,
          serveurs: [],
          message: String(data?.message ?? data?.error ?? `HTTP ${reponse.status}`),
        };
      } else {
        etat.mcp = {
          disponible: true,
          capacite: typeof data?.capacite === "boolean" ? data.capacite : null,
          serveurs: Array.isArray(data?.serveurs) ? data.serveurs : [],
          message: "",
        };
      }
    } catch (error) {
      etat.mcp = {
        disponible: false,
        capacite: null,
        serveurs: [],
        message: apiMessage(error, "état MCP illisible"),
      };
    }
    etat.erreur = erreurs.join(" · ");
    render();
  }

  root.replaceChildren(
    titre,
    identite,
    sectionCapacite,
    sectionEtat,
    sectionServeurs,
    sectionTest,
    erreurLecture,
    limites,
  );
  render();
  void refresh();
  return { element: root, refresh };
}
