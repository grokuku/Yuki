#!/usr/bin/env node
/**
 * MAQUETTE JETABLE (hors production) — BARRE LATÉRALE REPLIABLE + FIL PLEIN LARGEUR.
 *
 * Objet : faire VALIDER VISUELLEMENT les retours précis de l'utilisateur (2026-10-08)
 *   (1) le fil de conversation REMPLIT l'espace disponible (fini la colonne bornée à
 *       720 px et ses marges latérales vides) ; largeur de lecture réglable
 *       (`--read-max`) et compteur de CARACTÈRES PAR LIGNE affiché EN DIRECT ;
 *   (2) barre latérale à DEUX MODES pilotés par UN SEUL BOUTON : REPLIÉE par
 *       défaut (56 px, initiales) ou DÉPLIÉE (280 px) — plus de survol ni de
 *       punaise ; animation fluide, la conversation se redimensionne en même temps ;
 *   (3) actions de conversation : menu contextuel au CLIC DROIT + un « ⋯ » discret
 *       (alternative visible / accessible au doigt) ;
 *   (4) état « aucune conversation ouverte » (logo ❄️ + « Yuki » + invitation),
 *       affiché dans le MÊME shell (barre du haut + barre latérale visibles) ;
 *   (5) HORODATAGE : l'heure « juste HH:mm », petite et discrète, EN TÊTE de
 *       CHAQUE message (AU-DESSUS du texte) et un SÉPARATEUR DE JOUR (ligne
 *       interrompue portant la date complète en français au milieu, sans
 *       heure) quand le fil change de jour — au moins deux séparateurs.
 *
 * ⚠️ FIDÉLITÉ AU RÉEL (2026-10-10) : la maquette est ALIGNÉE sur le rendu réel
 *    mesuré dans Chromium headless (harnais E2E) — le rail EMPILE les
 *    conversations EN HAUT (largeur interne FIXE de 280 px, donc l'état actif
 *    est un conteneur arrondi découpé au bord du rail, pas un grand cadre vide),
 *    le « + » est en POINTILLÉS, le bouton chevron est un cadre arrondi à
 *    contour fin, les infos techniques de l'assistant sont EN BAS À DROITE
 *    (`.message__footer`) et l'heure est EN TÊTE (`.message__head`).
 *
 * ⚠️ C'EST UNE MAQUETTE, PAS DE LA PRODUCTION. AUCUN fichier de production
 *    n'est écrit : le script LIT `Yuki/public/ui/themes.css` (preset `neutre-dark`)
 *    et écrit uniquement `Yuki and Libs/_tools/chat-layout.html`.
 *
 * ⚠️ Cette maquette embarque un <script> INLINE (bouton de repli/dépli, clic droit,
 *    mesure en direct) pour être RÉELLEMENT manipulable dans la Preview. C'est
 *    admis ICI (maquette, hors production) : le code de production, lui, respecte
 *    la CSP stricte SANS script inline. Le HTML produit garde 0 `style=`, 0 <img>,
 *    0 <link>, 0 URL réseau.
 *
 * Couleurs : lues dans `Yuki/public/ui/themes.css`, preset `neutre-dark`, hex de
 * REPLI extrait de `--holaf-<nom>: var(--…, #hex)`. Si un token attendu manque,
 * le script ÉCHOUE (jamais de valeur inventée).
 *
 * IDEMPOTENT : deux exécutions ⇒ sortie identique octet pour octet.
 * Tout en français.
 *
 * Usage   : cd /projects/Yuki && node "Yuki and Libs/_tools/chat-layout.mjs"
 * Sortie  : "Yuki and Libs/_tools/chat-layout.html" (+ rapport et sha256 stdout).
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dirname;
const THEMES_CSS = join(HERE, "..", "Yuki", "public", "ui", "themes.css");
const OUT = join(HERE, "chat-layout.html");
const PRESET = "neutre-dark";

/* ═══════════════════════════════════════════════════════════════════════════
 * 1. Couleurs RÉELLES de production (lues dans themes.css, jamais modifiées)
 * ═════════════════════════════════════════════════════════════════════════ */

/** Extrait { --var: hex-de-repli } d'un bloc `:root[data-theme="<nom>"]`. */
function readPreset(source, name) {
  const re = new RegExp(`:root\\[data-theme="${name}"\\]\\s*\\{([\\s\\S]*?)\\}`);
  const m = source.match(re);
  if (!m) throw new Error(`preset « ${name} » introuvable dans ${THEMES_CSS}`);
  const out = {};
  for (const line of m[1].split("\n")) {
    const g = line.match(/--([\w-]+):\s*var\([^,]+,\s*(#[0-9a-fA-F]{3,6})\)/);
    if (g) out[g[1]] = g[2].toLowerCase();
  }
  return out;
}

/* Tokens exigés par la maquette (tous les paliers de surface + textes + états). */
const NEEDED = [
  "bg", "panel", "panel-2", "panel-3", "panel-hover", "border",
  "text", "muted", "accent", "accent-text", "danger", "user", "assistant", "ok",
];

const preset = readPreset(readFileSync(THEMES_CSS, "utf8"), PRESET);
const COL = {};
for (const key of NEEDED) {
  if (!preset[key]) {
    throw new Error(
      `token --${key} introuvable dans le preset « ${PRESET} » de ${THEMES_CSS} ` +
      `(hex de repli absent) : maquette INTERROMPUE plutôt que d'inventer une valeur.`,
    );
  }
  COL[key] = preset[key];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 2. Mesures retenues (affichées sous chaque cadre, pour lever toute ambiguïté)
 * ═════════════════════════════════════════════════════════════════════════ */

const M = {
  sidebarOpen: 280,   // barre dépliée
  rail: 56,           // barre repliée (rail d'initiales / d'icônes)
  gutter: 24,         // marge latérale de la zone de contenu
  topbar: 51,         // hauteur de la barre du haut (valeur RÉELLE mesurée)
  userBubble: 0.85,   // part de la largeur occupée par la bulle utilisateur
  animMs: 280,        // durée de l'animation d'ouverture / fermeture
  readMax: "none",    // largeur maximale de lecture (défaut : aucune borne = remplit)
};

const WIDE = { w: 1600, h: 900 };
const NARROW = { w: 720, h: 640 };

/* Échelle de la jauge de caractères (0 → 200 ch).
 * Doit rester cohérente avec les positions CSS `.gauge__tick--<n>` :
 *   60 → 30 % · 90 → 45 % · 120 → 60 % · 150 → 75 %. */
const SCALE_MAX = 200;

/* Le fil REMPLIT : plus de colonne bornée, donc le paragraphe d'assistant
 * occupe toute la largeur utile (fenêtre − barre − gouttières − padding bulle). */
function textWidth(frameWidth, sidebar) {
  return frameWidth - sidebar - 2 * M.gutter - 2 * 14 - 2; // − padding bulle (14 px) − bord (1 px)
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 3. Témoin typographique — une ligne de EXACTEMENT 90 caractères
 * ═════════════════════════════════════════════════════════════════════════ */

const WITNESS_LEN = 90;
const WITNESS_SRC =
  "La colonne de lecture borne la longueur de ligne pour rester confortable à lire sur un écran très large. ";
const witness = WITNESS_SRC.repeat(Math.ceil(WITNESS_LEN / WITNESS_SRC.length)).slice(0, WITNESS_LEN);
if (witness.length !== WITNESS_LEN) throw new Error("témoin typographique : longueur inattendue");

/* ═══════════════════════════════════════════════════════════════════════════
 * 4. Données réalistes (conversations + fil)
 * ═════════════════════════════════════════════════════════════════════════ */

/* Ligne compacte (validée 2026-12-23) : ni initiales, ni compteur de messages —
 * le titre et la DATE courte suffisent. */
const CONVERSATIONS = [
  { id: "c1", title: "Espace de lecture 16/9", date: "8 oct." },
  { id: "c2", title: "Générer les thèmes V2", date: "7 oct." },
  { id: "c3", title: "Latence de la voix TTS", date: "6 oct." },
  { id: "c4", title: "Badge « muet » des blocs", date: "4 oct." },
  { id: "c5", title: "Notes de la réunion produit", date: "1er oct." },
];

const ICON = {
  dots:
    '<svg class="ic ic--dots" viewBox="0 0 24 24" aria-hidden="true">' +
    '<circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  pencil:
    '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4l10-10-4-4L4 16v4z"/>' +
    '<path d="M13.6 6.4l4 4"/></svg>',
  trash:
    '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16"/>' +
    '<path d="M9.5 7V4h5v3"/><path d="M6.5 7l1 13h9l1-13"/></svg>',
  chevronRight:
    '<svg class="ic ic--chevron-right" viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
  chevronLeft:
    '<svg class="ic ic--chevron-left" viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
  volume:
    '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/>' +
    '<path d="M17 8.5a5 5 0 0 1 0 7"/></svg>',
  plus:
    '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
};

/* ─── Liste des conversations (avec « ⋯ » discret ; le clic droit ouvre le menu) ── */

function convItem(c, activeId) {
  const active = c.id === activeId;
  return `              <div class="conv${active ? " conv--active" : ""}" data-conv="${c.id}">
                <span class="conv__main">
                  <span class="conv__title">${c.title}</span>
                  <span class="conv__date">${c.date}</span>
                </span>
                <button class="conv__dots" type="button" aria-haspopup="menu" title="Actions — renommer / supprimer">${ICON.dots}</button>
              </div>`;
}

function sidebar(activeId) {
  const items = CONVERSATIONS.map((c) => convItem(c, activeId)).join("\n");
  return `          <aside class="sb">
            <div class="sb__inner">
              <div class="sb__top">
                <button class="sb__toggle" type="button" aria-expanded="false" aria-controls="sb" title="Déplier la barre latérale" aria-label="Déplier la barre latérale">${ICON.chevronRight}${ICON.chevronLeft}</button>
                <span class="sb__title">Conversations</span>
              </div>
              <button class="sb__new" type="button" title="Nouvelle conversation">
                <span class="sb__plus">${ICON.plus}</span>
                <span class="sb__newlabel">Nouvelle conversation</span>
              </button>
              <nav class="sb__list">
${items}
              </nav>
            </div>
          </aside>`;
}

/* ─── Heure des messages + séparateurs de jour ──────────────────────────────
 * L'heure est affichée PETITE et discrète, « juste l'heure » (HH:mm), EN TÊTE
 * du message (AU-DESSUS du texte) : bord extérieur à DROITE pour l'utilisateur,
 * bord GAUCHE pour l'assistant. La date complète n'apparaît QUE dans le
 * séparateur de jour (jamais sur les bulles).
 *
 * Les infos TECHNIQUES de l'assistant (« TTFT … · total … · N tok ») vont EN
 * BAS À DROITE (`.message__footer`) ; l'utilisateur n'en a AUCUNE.
 *
 * En production, le préfixe réel transmis au modèle et stocké sera
 * `[horodatage] YYYY-MM-DD HH:mm (heure locale)` ; l'heure ci-dessous n'en est
 * que la forme compacte affichée. */

function daySeparator(fullDate) {
  return `            <div class="daysep"><span class="daysep__label">${fullDate}</span></div>`;
}

function userMessage(text, time) {
  return `            <div class="message message--user">
              <span class="message__head message__head--end">${time}</span>
              <div class="message__body">
                <p class="p">${text}</p>
              </div>
            </div>`;
}

function assistantMessage(time, metaTail, bodyHtml) {
  return `            <div class="message message--assistant">
              <span class="message__head">${time}</span>
              <div class="message__body">
${bodyHtml}
              </div>
              <span class="message__footer">${metaTail}</span>
            </div>`;
}

const THREAD = [
  daySeparator("mercredi 7 octobre 2026"),
  userMessage("Est-ce que le fil pourrait afficher l'heure de chaque message ?", "21:14"),
  assistantMessage(
    "21:14",
    "TTFT 268 ms · total 1 940 ms · 142 tok",
    `                <p class="p">Oui. Je la poserai en petit sous chaque bulle, <b>juste l'heure</b> — la date complète reste dans le séparateur de jour, pour ne pas surcharger le fil.</p>`,
  ),
  daySeparator("jeudi 8 octobre 2026"),
  userMessage("Peux-tu me préparer une version 16/9 où le fil remplit l'espace, sans colonne bornée ?", "15:39"),
  assistantMessage(
    "15:41",
    "TTFT 312 ms · total 4 210 ms · 386 tok",
    `                <p class="p">J'ai supprimé la borne à 720 px : le fil occupe maintenant toute la largeur utile. La conséquence, volontaire, est que les lignes redeviennent longues — d'autant plus que la barre latérale se replie au repos.</p>
                <div class="code-block">
                  <span class="mute-badge">muet — non lu</span>
                  <pre><code>const LAYOUT = {
  sidebar: { open: 280, rail: 56 }, // dépliée par le bouton, repliée par défaut
  readMax: 'none',   // largeur de lecture réglable (px ou none)
  // NB : une ligne volontairement longue pour vérifier que le débordement reste CONFINÉ dans la bulle.
};</code></pre>
                </div>
                <ul class="list">
                  <li>le fil remplit désormais l'espace, y compris barre repliée ;</li>
                  <li>la largeur maximale est paramétrable (<code>--read-max</code>) ;</li>
                  <li>la zone de saisie suit exactement la même largeur de lecture.</li>
                </ul>`,
  ),
].join("\n\n");

function emptyState() {
  return `          <section class="main main--empty">
            <div class="empty">
              <div class="empty__logo">❄️</div>
              <div class="empty__name">Yuki</div>
              <p class="empty__hint">Sélectionnez une conversation ou créez-en une.</p>
              <button class="btn btn--new" type="button">${ICON.plus}<span>Nouvelle conversation</span></button>
              <p class="empty__honest">Aucune conversation n'est ouverte. <b>Ce n'est pas une erreur</b> : reprenez un fil à gauche, ou démarrez-en un nouveau.</p>
            </div>
          </section>`;
}

function appScreen(opts) {
  const cls = ["app"];
  if (opts.open) cls.push("is-open");
  return `        <div class="${cls.join(" ")}">
          <header class="tb">
            <div class="tb__brand">Yuki</div>
            <div class="tb__status">
              <span class="pill">Configuration</span>
              <span class="pill">Voix</span>
              <span class="pill pill--online">en ligne</span>
              <span class="pill">idle</span>
              <span class="pill pill--sel">Neutre ▾</span>
              <span class="tb__btn">${ICON.volume}</span>
            </div>
          </header>
          <div class="app__body">
${sidebar(opts.activeId || null)}
            <section class="main${opts.empty ? " main--empty" : ""}">
${opts.empty ? emptyState() : `              <div class="thread"><div class="col">${THREAD}
              </div></div>
              <footer class="composer">
                <div class="col composer__col">
                  <span class="input">Écrivez un message… (Entrée pour envoyer, Maj+Entrée pour un retour ligne)</span>
                  <span class="btn btn--send">Envoyer</span>
                  <span class="btn btn--stop">Stop</span>
                </div>
              </footer>`}
            </section>
          </div>
        </div>`;
}

function measures(list) {
  return `\n          <ul class="measures">${list
    .map((it) => `\n            <li><b>${it[0]}</b> ${it[1]}</li>`)
    .join("")}\n          </ul>`;
}

function figure({ id, screenClass, opts, title, hint, list }) {
  return `
      <figure class="frame" id="${id}">
        <figcaption class="frame__cap"><span class="tag">${title}</span></figcaption>
        ${hint ? `<p class="frame__hint">${hint}</p>` : ""}
        <div class="screen ${screenClass}">${appScreen(opts)}</div>${measures(list)}
      </figure>`;
}

const FIG_A = figure({
  id: "etat-a", screenClass: "screen--wide",
  opts: { activeId: "c1" },
  title: "(a) REPLIÉE par défaut — 56 px · fenêtre 1600 × 900",
  hint: "Cliquez le bouton en haut de la barre latérale : elle se déplie à 280 px en douceur et le fil se redimensionne en même temps. Un second clic la replie (le survol ne l'ouvre plus). Clic droit (ou « ⋯ ») sur une conversation pour renommer / supprimer. Les conversations sont EMPILÉES EN HAUT (comme dans l'appli). Le fil est horodaté : l'heure discrète EN TÊTE de chaque message (au-dessus du texte), les infos techniques de l'assistant en bas à droite.",
  list: [
    ["barre latérale", "repliée · <b>bouton déplier/replier</b> · 56 px ⇄ 280 px"],
    ["conversations", "empilées EN HAUT · larges de 268 px (découpées au bord du rail)"],
    ["conversation active", "conteneur arrondi à faible teinte d'accent, <b>découpé au bord du rail</b>"],
    ["largeur de lecture", "pleine largeur (réglable · <code>--read-max</code>) = <b data-live=\"rmax\">none</b>"],
    ["caractères par ligne", "≈ <b data-live=\"cpl\">—</b> (largeur de texte <b data-live=\"px\">—</b>)"],
    ["bulle utilisateur", "85 % de la largeur de lecture"],
    ["horodatage", "heure « juste HH:mm » EN TÊTE de chaque message · infos techniques de l'assistant en bas à droite"],
  ],
});

const FIG_B = figure({
  id: "etat-b", screenClass: "screen--wide",
  opts: { open: true, activeId: "c1" },
  title: "(b) DÉPLIÉE (bouton) — 280 px · fenêtre 1600 × 900",
  hint: "Le bouton est en état « déplié » : la barre reste grande même quand la souris s'éloigne. Un second clic la replie — le bouton décide seul.",
  list: [
    ["barre latérale", "dépliée par le bouton · 280 px"],
    ["état du bouton", "<b>déplié (reste dépliée)</b>"],
    ["items de conversation", "ligne COMPACTE (sans avatar) : titre tronqué + date courte sur une ligne ; l'active porte une <b>barre orange</b> à gauche"],
    ["caractères par ligne", "≈ <b data-live=\"cpl\">—</b> (largeur de texte <b data-live=\"px\">—</b>)"],
    ["actions", "clic droit ou « ⋯ » → menu renommer / supprimer"],
  ],
});

const FIG_C = figure({
  id: "etat-c", screenClass: "screen--narrow",
  opts: { activeId: "c2" },
  title: "(c) Fenêtre ÉTROITE — 720 × 640 (repliée)",
  hint: "Même règle : le fil remplit la largeur. Sous cette taille, le bouton de la barre la déplie PAR-DESSUS le fil.",
  list: [
    ["barre latérale", "repliée · 56 px"],
    ["conversations", "empilées en haut · 268 px de large (découpées à 56 px)"],
    ["zone de contenu", `${NARROW.w - M.rail} px`],
    ["caractères par ligne", "≈ <b data-live=\"cpl\">—</b> (largeur de texte <b data-live=\"px\">—</b>)"],
  ],
});

const FIG_D = figure({
  id: "etat-d", screenClass: "screen--wide",
  opts: { open: true, activeId: null, empty: true },
  title: "(d) AUCUNE conversation ouverte — 1600 × 900",
  hint: "État affiché après avoir supprimé la conversation ouverte. Même shell (barre du haut + barre latérale visibles) : aucune conversation n'est active à gauche, le panneau invite à en reprendre ou créer une.",
  list: [
    ["panneau", "vide — logo ❄️ + « Yuki » + invitation"],
    ["barre latérale", "dépliée par le bouton · 280 px"],
    ["conversation active", "<b>aucune</b> (message honnête : ce n'est pas une erreur)"],
  ],
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 5. Page HTML autonome
 * ═════════════════════════════════════════════════════════════════════════ */

const html = `<!doctype html>
<html lang="fr" data-theme="${PRESET}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Yuki — barre repliable + fil plein (maquette)</title>
<style>
:root {
  --bg: ${COL.bg};
  --panel: ${COL.panel};
  --panel-2: ${COL["panel-2"]};
  --panel-3: ${COL["panel-3"]};
  --panel-hover: ${COL["panel-hover"]};
  --border: ${COL.border};
  --text: ${COL.text};
  --muted: ${COL.muted};
  --accent: ${COL.accent};
  --accent-text: ${COL["accent-text"]};
  --danger: ${COL.danger};
  --user: ${COL.user};
  --assistant: ${COL.assistant};
  --ok: ${COL.ok};

  --m-sidebar: ${M.sidebarOpen}px;
  --m-rail: ${M.rail}px;
  --m-gutter: ${M.gutter}px;
  --m-topbar: ${M.topbar}px;
  --read-max: ${M.readMax};
  --anim: ${M.animMs}ms cubic-bezier(.4, 0, .2, 1);
  --doc-bg: color-mix(in srgb, var(--bg) 55%, #000);
}

* { box-sizing: border-box; }

body {
  margin: 0;
  padding: 28px 28px 64px;
  background: var(--doc-bg);
  color: var(--text);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  overflow-x: auto;
}

h1 { font-size: 20px; margin: 0 0 6px; }
h2 { font-size: 13px; margin: 26px 0 10px; color: var(--muted); font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }
.lead { color: var(--muted); max-width: 108ch; margin: 0 0 8px; }
.lead b { color: var(--text); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--text); }

/* ─── Sonde de mesure : hors écran, jamais visible ─────────────────────── */
.sonde {
  position: absolute; left: -10000px; top: 0;
  white-space: nowrap; visibility: hidden;
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

/* ─── Témoin typographique (90 caractères) ─────────────────────────────── */
.witness { margin: 20px 0 4px; }
.witness__box {
  width: 90ch; max-width: 100%;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
}
.witness__line { font-size: 15px; line-height: 1.5; color: var(--text); }
.witness__label { margin: 8px 0 0; font-size: 12px; color: var(--muted); max-width: 90ch; }
.witness__label b { color: var(--text); }

/* ─── Mesure EN DIRECT : jauge graduée 60 / 90 / 120 / 150 ──────────────── */
.mesure { margin: 4px 0 0; }
.gauge {
  position: relative;
  height: 36px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--panel);
  overflow: hidden;
}
.gauge__band {
  position: absolute; top: 0; bottom: 0; left: 30%; width: 15%;
  background: color-mix(in srgb, var(--ok) 20%, transparent);
  border-left: 1px dashed color-mix(in srgb, var(--ok) 55%, var(--border));
  border-right: 1px dashed color-mix(in srgb, var(--ok) 55%, var(--border));
}
.gauge__fill {
  position: absolute; top: 0; bottom: 0; left: 0; width: 0;
  background: color-mix(in srgb, var(--accent) 26%, transparent);
}
.gauge__mark { position: absolute; top: 0; bottom: 0; left: 0; width: 2px; background: var(--accent); }
.gauge__tick { position: absolute; top: 0; height: 11px; width: 0; border-left: 1px solid var(--border); }
.gauge__tick span { position: absolute; top: 12px; left: 4px; font-size: 10.5px; color: var(--muted); }
.gauge__tick--60 { left: 30%; }
.gauge__tick--90 { left: 45%; }
.gauge__tick--120 { left: 60%; }
.gauge__tick--150 { left: 75%; }
.mesure__read { margin: 12px 0 0; font-size: 13.5px; color: var(--muted); }
.mesure__read b { color: var(--accent); }
.mesure__ctrl { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0 0; font-size: 12.5px; color: var(--muted); }
.chip {
  font: inherit; font-size: 12.5px; padding: 5px 12px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--panel-2); color: var(--muted); cursor: pointer;
}
.chip:hover { color: var(--text); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.chip--on { color: var(--accent-text); background: var(--accent); border-color: var(--accent); }
.mesure__legend { margin: 10px 0 0; font-size: 12px; color: var(--muted); max-width: 108ch; }
.mesure__legend b { color: var(--text); }

/* ─── Cadres (fenêtres) ────────────────────────────────────────────────── */
.frame { margin: 0 0 34px; padding: 0; }
.frame__cap { margin: 0 0 6px; }
.frame__hint { margin: 0 0 10px; font-size: 12.5px; color: var(--muted); max-width: 120ch; }
.frame .tag {
  display: inline-block;
  font-size: 12.5px; font-weight: 700; color: var(--accent);
  border: 1px solid var(--border); border-radius: 999px; padding: 3px 12px;
  background: var(--panel);
}

.screen {
  position: relative;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
}
.screen--wide { width: 1600px; height: 900px; }
.screen--narrow { width: 720px; height: 640px; }

/* ─── Application (flex : barre du haut + corps) ───────────────────────── */
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

.tb {
  flex: 0 0 var(--m-topbar);
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 0 16px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.tb__brand { font-weight: 700; letter-spacing: 0.02em; }
.tb__status { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tb__btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 26px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
}
.pill {
  font-size: 12px; padding: 3px 10px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--panel-2); color: var(--muted);
}
.pill--online { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--border)); }
.pill--sel { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 55%, var(--border)); }

.app__body { flex: 1 1 auto; min-height: 0; display: flex; }

/* ─── Barre latérale : repliée 56 px, dépliée 280 px (animation) ─────────
 * MÊME mécanisme que la production : la barre change de largeur, mais son
 * contenu vit dans une colonne interne de largeur FIXE (280 px) qui ne se
 * recompose pas pendant l'animation. Conséquence VISIBLE et RÉELLE : dans le
 * rail (56 px), chaque conversation garde 268 px de large et son surlignage
 * ACTIF est DÉCOUPÉ au bord du rail — un conteneur arrondi qui déborde vers la
 * droite (ce n'est PAS un grand cadre vide). */
.sb {
  flex: 0 0 auto;
  width: var(--m-rail);
  display: flex; flex-direction: column;
  overflow: hidden;
  background: var(--panel);
  border-right: 1px solid var(--border);
  transition: width var(--anim);
}
.app.is-open .sb { width: var(--m-sidebar); }
.sb__inner {
  width: var(--m-sidebar);
  height: 100%;
  display: flex; flex-direction: column;
  min-height: 0;
}

.sb__top { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 12px 14px 6px; }
.sb__title {
  flex: 1 1 auto; min-width: 0;
  font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted);
  white-space: nowrap; overflow: hidden;
  opacity: 0; transition: opacity 0.18s ease 0.06s;
}
.app.is-open .sb__title { opacity: 1; }
.sb__toggle {
  flex: 0 0 auto;
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--panel-2); color: var(--muted); cursor: pointer;
}
.sb__toggle:hover { color: var(--text); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.sb__toggle .ic--chevron-left { display: none; }
.app.is-open .sb__toggle .ic--chevron-left { display: inline-block; }
.app.is-open .sb__toggle .ic--chevron-right { display: none; }

.sb__new {
  flex: 0 0 auto;
  display: flex; align-items: center; gap: 8px;
  margin: 6px 8px; padding: 9px 10px;
  border: 1px dashed var(--border); border-radius: 10px;
  background: transparent; color: var(--text);
  font: inherit; white-space: nowrap; cursor: pointer;
}
.sb__new:hover { background: var(--panel-hover); border-style: solid; }
.sb__plus { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; color: var(--accent); }
.sb__newlabel { opacity: 0; transition: opacity 0.18s ease 0.06s; }
.app.is-open .sb__newlabel { opacity: 1; }

.sb__list { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 2px; padding: 6px; overflow: hidden; }

/* Liste COMPACTE (validée 2026-12-23) : pas de pastille d'initiales ; titre
   tronqué + date courte sur UNE ligne ; l'état actif est une BARRE verticale
   d'accent (2 px) à gauche + un fond teinté, au lieu d'un cadre complet. */
.conv {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 10px;
  border: 1px solid transparent; border-left: 2px solid transparent;
  border-radius: 8px; cursor: pointer;
}
.conv:hover { background: var(--panel-hover); }
.conv--active {
  background: color-mix(in srgb, var(--accent) 14%, var(--panel-2));
  border-left-color: var(--accent);
  border-radius: 0 8px 8px 0;
}
.conv__main { flex: 1 1 auto; min-width: 0; display: flex; align-items: baseline; gap: 8px; opacity: 0; transition: opacity 0.18s ease 0.06s; }
.app.is-open .sb .conv__main { opacity: 1; }
.conv__title { flex: 1 1 auto; min-width: 0; display: block; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.conv--active .conv__title { font-weight: 600; }
.conv__date { flex: 0 0 auto; display: block; font-size: 11px; color: var(--muted); white-space: nowrap; }
/* Rail replié : la ligne devient une tuile (l'état actif reste lisible). */
.app:not(.is-open) .conv { width: 40px; height: 26px; padding: 0; gap: 4px; }
.conv__dots {
  flex: 0 0 auto;
  display: inline-flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--panel); color: var(--muted);
  cursor: pointer; opacity: 0; transition: opacity 0.15s;
}
.conv:hover .conv__dots, .conv--active .conv__dots { opacity: 0.95; }
.conv__dots:hover { color: var(--text); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.app:not(.is-open) .conv__dots { opacity: 0; }

/* ─── Zone principale : fil + saisie ─────────────────────────────────── */
.main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.thread { flex: 1 1 auto; min-height: 0; overflow: hidden; padding: 20px var(--m-gutter); }
.col { width: 100%; max-width: var(--read-max); }
.thread .col { display: flex; flex-direction: column; gap: 12px; }

.message {
  min-width: 0; max-width: 100%; overflow: hidden;
  padding: 10px 14px;
  border: 1px solid var(--border); border-radius: 14px;
}
.message--user { align-self: flex-end; width: 85%; background: var(--user); }
.message--assistant { align-self: flex-start; width: 100%; background: var(--assistant); }
/* Deux tours assistant CONSÉCUTIFS (rapport réinjecté, sans bulle utilisateur) :
   une ligne d'air s'ajoute aux 12 px du conteneur — séparation PUREMENT visuelle
   (miroir fidèle de Yuki/public/ui/styles.css). */
.message--assistant + .message--assistant { margin-top: 22px; }

.message__body { white-space: normal; }
.p { margin: 0 0 8px; }
.p:last-child { margin-bottom: 0; }

.code-block { margin: 0 0 8px; padding-left: 8px; border-left: 3px solid var(--border); overflow: hidden; }
.mute-badge { display: inline-block; margin-bottom: 4px; font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
.code-block pre {
  margin: 0; padding: 10px 12px; max-width: 100%;
  background: var(--panel-3); border: 1px solid var(--border); border-radius: 8px;
  overflow-x: auto;
}
.code-block code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; white-space: pre; color: var(--text); }

.tbl-wrap { margin: 0 0 8px; max-width: 100%; overflow-x: auto; }
.tbl { border-collapse: collapse; font-size: 0.95em; color: var(--text); }
.tbl th, .tbl td { border: 1px solid var(--border); padding: 4px 8px; text-align: left; white-space: nowrap; }
.tbl th { background: var(--panel-3); color: var(--muted); font-weight: 600; }

.list { margin: 0; padding-left: 1.5em; }
.list li { margin: 2px 0; }

/* En-tête de message : l'heure « juste HH:mm », EN TÊTE (AU-DESSUS du texte).
 * Bord extérieur à DROITE pour l'utilisateur, à GAUCHE pour l'assistant. */
.message__head {
  display: block; margin-bottom: 4px; font-size: 11px; color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.message__head--end { text-align: right; }
/* Infos TECHNIQUES de l'assistant (TTFT … · total … · N tok) : EN BAS À
 * DROITE. L'utilisateur n'en a AUCUNE. */
.message__footer {
  display: block; margin-top: 6px; text-align: right; font-size: 11px;
  color: var(--muted); font-variant-numeric: tabular-nums;
}

/* ─── Séparateur de jour : ligne interrompue, date complète au milieu ──── */
.daysep { display: flex; align-items: center; gap: 12px; margin: 16px 0 4px; }
.daysep::before, .daysep::after {
  content: ""; flex: 1 1 0; height: 1px;
  background: color-mix(in srgb, var(--border) 72%, transparent);
}
.daysep__label { flex: 0 0 auto; font-size: 11.5px; color: var(--muted); letter-spacing: 0.02em; white-space: nowrap; }

.composer { border-top: 1px solid var(--border); background: var(--panel); padding: 12px var(--m-gutter) 16px; }
.composer__col { display: flex; gap: 8px; align-items: flex-end; }
.input {
  flex: 1; min-width: 0; min-height: 44px;
  padding: 11px 12px; border: 1px solid var(--border); border-radius: 10px;
  background: var(--panel-2); color: var(--muted);
}
.btn {
  display: inline-flex; align-items: center; gap: 8px; padding: 11px 16px;
  border: 1px solid var(--border); border-radius: 10px; font: inherit; font-weight: 600;
}
.btn--send { background: var(--accent); color: var(--accent-text); }
.btn--stop { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 50%, var(--border)); }

/* ─── État vide (aucune conversation ouverte) ──────────────────────────── */
.main--empty { align-items: center; justify-content: center; }
.empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px; padding: 24px; max-width: 56ch; }
.empty__logo {
  display: flex; align-items: center; justify-content: center;
  width: 76px; height: 76px; border-radius: 50%;
  font-size: 40px; line-height: 1;
  background: var(--panel-2); border: 1px solid var(--border);
}
.empty__name { font-size: 22px; font-weight: 700; letter-spacing: 0.01em; }
.empty__hint { margin: 0; color: var(--muted); }
.empty__honest { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
.empty__honest b { color: var(--text); }
.btn--new { background: var(--accent); color: var(--accent-text); border-color: var(--accent); cursor: pointer; }

/* ─── Menu contextuel + retour visuel (toast) ──────────────────────────── */
.menu {
  position: fixed; z-index: 50; min-width: 190px; padding: 5px;
  border: 1px solid var(--border); border-radius: 10px;
  background: var(--panel); box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
}
.menu[hidden] { display: none; }
.menu__title {
  max-width: 230px; padding: 5px 9px; margin-bottom: 4px;
  font-size: 11px; color: var(--muted);
  border-bottom: 1px solid var(--border);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.menu__item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 9px; border: 0; border-radius: 7px;
  background: transparent; color: var(--text); font: inherit; font-size: 13px; text-align: left; cursor: pointer;
}
.menu__item:hover { background: var(--panel-hover); }
.menu__item--danger { color: var(--danger); }

.toast {
  position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%);
  max-width: 70%; padding: 9px 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border)); border-radius: 10px;
  background: var(--panel); color: var(--text); font-size: 12.5px;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.5);
}

/* ─── Mesures sous chaque cadre ────────────────────────────────────────── */
.measures {
  display: flex; flex-wrap: wrap; gap: 6px 22px;
  margin: 10px 0 0; padding: 0; list-style: none;
  font-size: 12.5px; color: var(--muted);
}
.measures b { color: var(--text); font-weight: 600; }

footer.note {
  margin-top: 10px; border-top: 1px solid var(--border); padding-top: 14px;
  color: var(--muted); font-size: 12.5px; max-width: 120ch;
}
footer.note b { color: var(--text); }
footer.note ul { margin: 8px 0 0; padding-left: 1.4em; }
footer.note li { margin: 4px 0; }
footer.note code { color: var(--text); font-family: ui-monospace, Menlo, Consolas, monospace; }

.ic { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.ic--dots { fill: currentColor; stroke: none; }
</style>
</head>
<body>
  <h1>Yuki — barre latérale repliable + fil plein largeur</h1>
  <p class="lead">
    Maquette <b>hors production</b>, pour <b>décider sur le visuel</b>. Couleurs lues dans
    <code>Yuki/public/ui/themes.css</code> (preset <b>${PRESET}</b>), <b>aucun</b> fichier de production modifié.
    Aucune ressource externe, aucun style en ligne. <b>Le bouton de repli/dépli et le clic droit fonctionnent vraiment</b> :
    essayez-les dans la Preview. <b>Agencement du fil (aligné sur le réel) :</b> l'<b>heure discrète</b> est EN TÊTE de
    chaque message (au-dessus du texte), les <b>infos techniques</b> de l'assistant sont <b>en bas à droite</b>, et un
    <b>séparateur de jour</b> (ligne + date complète au milieu) marque le changement de jour.
  </p>

  <section class="witness">
    <h2>Témoin typographique — 90 caractères</h2>
    <div class="witness__box">
      <div class="witness__line">${witness}</div>
    </div>
    <p class="witness__label">
      Cette ligne compte <b>exactement ${WITNESS_LEN} caractères</b> ; la boîte a la largeur de 90 « ch ».
      Cible confortable usuelle : <b>60 – 90 caractères par ligne</b>.
    </p>
  </section>

  <section class="mesure">
    <h2>Mesure EN DIRECT — caractères par ligne</h2>
    <div class="gauge" id="gauge">
      <div class="gauge__band"></div>
      <div class="gauge__fill" id="gauge-fill"></div>
      <span class="gauge__tick gauge__tick--60"><span>60</span></span>
      <span class="gauge__tick gauge__tick--90"><span>90</span></span>
      <span class="gauge__tick gauge__tick--120"><span>120</span></span>
      <span class="gauge__tick gauge__tick--150"><span>150</span></span>
      <div class="gauge__mark" id="gauge-mark"></div>
    </div>
    <p class="mesure__read">
      Cadre (a), fenêtre 1600 px — valeur actuelle : <b id="cpl-value">—</b> caractères par ligne,
      largeur de texte <b id="cpl-px">—</b>.
    </p>
    <div class="mesure__ctrl">
      <span>Largeur de lecture réglable (<code>--read-max</code>) :</span>
      <button class="chip chip--on" type="button" data-max="none" aria-pressed="true">aucune (remplir)</button>
      <button class="chip" type="button" data-max="1400px" aria-pressed="false">1400 px</button>
      <button class="chip" type="button" data-max="1200px" aria-pressed="false">1200 px</button>
      <button class="chip" type="button" data-max="1000px" aria-pressed="false">1000 px</button>
      <button class="chip" type="button" data-max="900px" aria-pressed="false">900 px</button>
    </div>
    <p class="mesure__legend">
      La valeur se met à jour <b>en direct</b> : cliquez le bouton de repli/dépli de la barre d'un cadre (280 px) ou
      changez la largeur ci-dessus. Le repère vert marque la plage confortable <b>60 – 90</b>.
    </p>
  </section>

  <h2>États à valider</h2>
${FIG_A}
${FIG_B}
${FIG_C}
${FIG_D}
  <footer class="note">
    <b>Compromis signalés</b> :
    <ul>
      <li><b>Horodatage (à implémenter plus tard)</b> — en production, un préfixe <code>[horodatage] YYYY-MM-DD HH:mm (heure locale)</code> sera <b>transmis au modèle</b> et <b>stocké</b> en tête de chaque message (Yuki sait enfin « quand » nous sommes) ; il sera aussi <b>visible dans le fil</b>, sous forme compacte « juste l'heure ». Les <b>souvenirs</b> porteront eux aussi leur date (champ <code>at</code>), pour que le rappel mémoire dise « quand ». La maquette affiche l'heure EN TÊTE de chaque message (au-dessus du texte) et la date complète dans le séparateur de jour ; les infos techniques de l'assistant sont en bas à droite.</li>
      <li><b>Clic droit vs « ⋯ »</b> — le menu contextuel (clic droit) est le geste le plus rapide à la souris, mais il est <b>invisible</b> (rien n'indique qu'il existe) et <b>inaccessible au doigt</b> (pas de clic droit tactile). Le <b>« ⋯ »</b> discret, révélé au survol (et toujours visible sur la conversation active), rend l'action <b>découvrable et accessible</b>. Les deux ouvrent le <b>même</b> menu (renommer / supprimer).</li>
      <li><b>Largeur réglable</b> — le fil remplit l'espace par défaut (<code>--read-max: none</code>). La largeur maximale de lecture est <b>paramétrable</b> : utilisez les boutons du témoin de mesure pour voir l'effet sur la longueur de ligne.</li>
      <li><b>Barre latérale</b> — <b>repliée par défaut</b> (56 px), dépliée à 280 px par un <b>BOUTON déplier/replier</b> (plus de survol, plus de punaise : le bouton décide seul). La conversation se redimensionne <b>en même temps</b> (animation ${M.animMs} ms sur la largeur).</li>
      <li><b>Fidélité au rendu réel (2026-10-10)</b> — cette maquette est ALIGNÉE sur le rendu réel mesuré dans Chromium headless : le rail <b>EMPILE les conversations EN HAUT</b> (colonne interne de largeur FIXE 280 px), le « <b>+</b> » est en <b>POINTILLÉS</b>, le bouton chevron est un cadre arrondi à contour fin, et la conversation <b>ACTIVE</b> porte un conteneur arrondi à faible teinte d'accent — <b>découpé au bord du rail</b> en mode replié (un grand cadre plein aurait été un mensonge).</li>
      <li><b>Script INLINE (maquette uniquement)</b> — cette page embarque un <code>&lt;script&gt;</code> inline pour rendre le bouton de repli/dépli, le clic droit et la mesure <b>réellement utilisables</b>. C'est <b>propre à la maquette (hors production)</b> : le code de production respecte la CSP stricte, sans script inline.</li>
    </ul>
  </footer>

  <span class="sonde" id="sonde" aria-hidden="true">${witness}</span>

  <div class="menu" id="menu" role="menu" hidden>
    <div class="menu__title" id="menu-title">Conversation</div>
    <button class="menu__item" type="button" role="menuitem" data-act="rename">${ICON.pencil}<span>Renommer</span></button>
    <button class="menu__item menu__item--danger" type="button" role="menuitem" data-act="delete">${ICON.trash}<span>Supprimer</span></button>
  </div>

  <script>
  (function () {
    "use strict";

    /* Échelle de la jauge (0 → 200 caractères). Doit rester cohérente avec
     * les positions CSS .gauge__tick--60/90/120/150 (30/45/60/75 %). */
    var SCALE_MAX = ${SCALE_MAX};

    var sonde = document.getElementById("sonde");
    function avgCharPx() {
      var w = sonde.getBoundingClientRect().width;
      var n = sonde.textContent.length;
      return n ? w / n : 0;
    }

    /* ── Barre latérale : repli/dépli par le BOUTON (plus de survol) ───── */
    var apps = Array.prototype.slice.call(document.querySelectorAll(".app"));
    apps.forEach(function (app) {
      var toggle = app.querySelector(".sb__toggle");
      if (!toggle) return;
      function syncSidebarToggle() {
        var on = app.classList.contains("is-open");
        var label = on ? "Replier la barre latérale" : "Déplier la barre latérale";
        toggle.setAttribute("aria-expanded", on ? "true" : "false");
        toggle.setAttribute("aria-label", label);
        toggle.setAttribute("title", label);
      }
      toggle.addEventListener("click", function (e) {
        e.stopPropagation();
        app.classList.toggle("is-open");
        syncSidebarToggle();
      });
      syncSidebarToggle();
    });

    /* ── Mesure en direct des caractères par ligne ─────────────────────── */
    var frames = Array.prototype.slice.call(document.querySelectorAll(".frame"));
    function measureFrame(frame) {
      var p = frame.querySelector(".message--assistant .p");
      var cplEl = frame.querySelector("[data-live='cpl']");
      var pxEl = frame.querySelector("[data-live='px']");
      if (!p) { if (cplEl) cplEl.textContent = "—"; if (pxEl) pxEl.textContent = "—"; return null; }
      var w = p.clientWidth;
      var cp = avgCharPx();
      var cpl = cp ? Math.round(w / cp) : 0;
      if (cplEl) cplEl.textContent = String(cpl);
      if (pxEl) pxEl.textContent = Math.round(w) + " px";
      return { cpl: cpl, px: Math.round(w) };
    }
    function updateAll() {
      var ref = null;
      for (var i = 0; i < frames.length; i++) {
        var m = measureFrame(frames[i]);
        if (m && !ref) ref = m;
      }
      var val = document.getElementById("cpl-value");
      var pxEl = document.getElementById("cpl-px");
      var fill = document.getElementById("gauge-fill");
      var mark = document.getElementById("gauge-mark");
      if (!ref) { if (val) val.textContent = "—"; if (pxEl) pxEl.textContent = "—"; return; }
      var pct = Math.max(0, Math.min(100, (ref.cpl / SCALE_MAX) * 100));
      if (fill) fill.style.width = pct.toFixed(2) + "%";
      if (mark) mark.style.left = pct.toFixed(2) + "%";
      if (val) val.textContent = String(ref.cpl);
      if (pxEl) pxEl.textContent = ref.px + " px";
    }

    /* ── Largeur de lecture réglable (--read-max) ──────────────────────── */
    var chips = Array.prototype.slice.call(document.querySelectorAll(".chip[data-max]"));
    chips.forEach(function (chip) {
      chip.addEventListener("click", function () {
        var v = chip.getAttribute("data-max");
        document.documentElement.style.setProperty("--read-max", v);
        chips.forEach(function (c) {
          var on = c === chip;
          c.classList.toggle("chip--on", on);
          c.setAttribute("aria-pressed", on ? "true" : "false");
        });
        var rmax = document.querySelector("[data-live='rmax']");
        if (rmax) rmax.textContent = v;
        updateAll();
      });
    });

    /* ── Menu contextuel (clic droit) + « ⋯ » ──────────────────────────── */
    var menu = document.getElementById("menu");
    var menuConv = null;
    function openMenu(conv, x, y) {
      menuConv = conv;
      var t = conv.querySelector(".conv__title");
      var titleEl = document.getElementById("menu-title");
      if (titleEl) titleEl.textContent = t ? t.textContent : "Conversation";
      menu.hidden = false;
      var mw = menu.offsetWidth;
      var mh = menu.offsetHeight;
      var left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
      var top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    }
    function closeMenu() { menu.hidden = true; menuConv = null; }

    function toast(conv, act) {
      var screen = conv.closest(".screen");
      if (!screen) return;
      var old = screen.querySelector(".toast");
      if (old) old.parentNode.removeChild(old);
      var t = conv.querySelector(".conv__title");
      var name = t ? t.textContent : "cette conversation";
      var el = document.createElement("div");
      el.className = "toast";
      if (act === "rename") {
        el.textContent = "Démo — « Renommer » : le titre de « " + name + " » deviendrait modifiable.";
      } else {
        el.textContent = "Démo — « Supprimer » : « " + name + " » serait mise de côté et le panneau afficherait l'état vide (cadre d).";
      }
      screen.appendChild(el);
      window.setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 3800);
    }

    document.addEventListener("contextmenu", function (e) {
      var conv = e.target && e.target.closest ? e.target.closest(".conv") : null;
      if (!conv) { closeMenu(); return; }
      e.preventDefault();
      openMenu(conv, e.clientX, e.clientY);
    });
    document.addEventListener("click", function (e) {
      var t = e.target;
      var dots = t && t.closest ? t.closest(".conv__dots") : null;
      if (dots) {
        e.preventDefault();
        e.stopPropagation();
        var r = dots.getBoundingClientRect();
        openMenu(dots.closest(".conv"), r.right - 4, r.bottom + 4);
        return;
      }
      if (!(t && t.closest && t.closest(".menu"))) closeMenu();
    });
    menu.addEventListener("click", function (e) {
      var item = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
      if (!item) return;
      e.stopPropagation();
      if (menuConv) toast(menuConv, item.getAttribute("data-act"));
      closeMenu();
    });

    /* ── Mise à jour continue (animation, redimensionnement, réglage) ──── */
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(function () { updateAll(); });
      frames.forEach(function (f) {
        var p = f.querySelector(".message--assistant .p");
        if (p) ro.observe(p);
      });
    }
    window.addEventListener("resize", updateAll);
    updateAll();
  })();
  </script>
</body>
</html>
`;

/* ═══════════════════════════════════════════════════════════════════════════
 * 6. Écriture + rapport
 * ═════════════════════════════════════════════════════════════════════════ */

writeFileSync(OUT, html, "utf8");
const sha = createHash("sha256").update(html).digest("hex");

const cplOpen = Math.round(textWidth(WIDE.w, M.sidebarOpen) / 7.7); // estimation indicative
const cplRail = Math.round(textWidth(WIDE.w, M.rail) / 7.7);

console.log("═".repeat(78));
console.log(`Maquette barre repliable + fil plein — preset « ${PRESET} »`);
console.log("═".repeat(78));
console.log("Couleurs lues dans themes.css :");
for (const k of NEEDED) console.log(`  --${k.padEnd(12)} ${COL[k]}`);
console.log("\nMesures :");
console.log(`  barre dépliée .......... ${M.sidebarOpen} px`);
console.log(`  barre repliée .......... ${M.rail} px`);
console.log(`  animation .............. ${M.animMs} ms (largeur)`);
console.log(`  largeur lecture........ réglable · --read-max = ${M.readMax}`);
console.log(`  gouttière .............. ${M.gutter} px`);
console.log(`  barre du haut .......... ${M.topbar} px`);
console.log(`  témoin typographique ... ${WITNESS_LEN} caractères (boîte 90 ch)`);
console.log(`  jauge ................. échelle 0 – ${SCALE_MAX} ch · repères 60/90/120/150`);
console.log("\nCadres :");
console.log(`  (a) repliée (défaut)  ${WIDE.w} × ${WIDE.h}   bouton → ${M.sidebarOpen} px`);
console.log(`  (b) dépliée (bouton)  ${WIDE.w} × ${WIDE.h}   ${M.sidebarOpen} px`);
console.log(`  (c) étroite           ${NARROW.w} × ${NARROW.h}   repliée ${M.rail} px`);
console.log(`  (d) aucune ouverte    ${WIDE.w} × ${WIDE.h}   vide, même shell`);
console.log(`\nLargeur de texte indicative (fenêtre ${WIDE.w} px, police 15 px) :`);
console.log(`  repliée  ≈ ${textWidth(WIDE.w, M.rail)} px  (~${cplRail} caractères/ligne, estimation)`);
console.log(`  dépliée  ≈ ${textWidth(WIDE.w, M.sidebarOpen)} px  (~${cplOpen} caractères/ligne, estimation)`);
console.log("  (valeur réelle affichée EN DIRECT dans la maquette)");
console.log(`\nÉcrit : ${OUT}`);
console.log(`  taille   ${html.length} caractères`);
console.log(`  sha256   ${sha}`);
