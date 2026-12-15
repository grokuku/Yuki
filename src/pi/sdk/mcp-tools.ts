/**
 * OUTILS MCP EXPOSÉS AU MODÈLE (lot 3) — une définition Pi/SDK par outil
 * DÉCOUVERT au démarrage de l'host.
 *
 * ⚠️ POURQUOI CE FICHIER EST ICI (et pas dans `src/mcp/`) : la garde de frontière
 * (`tests/pi/boundary.test.ts`, invariant 3) interdit à tout fichier hors
 * `src/pi/**` d'importer le SDK — et une définition d'outil a besoin de
 * `defineTool` et de `Type`. La DÉCOUVERTE, elle, reste dans `src/mcp/`
 * (`decouverte.ts`) : ce fichier ne fait que traduire un outil découvert en
 * définition d'outil, et router l'appel par le PORT.
 *
 * ⚠️ LE SCHÉMA VIENT DU SERVEUR (`inputSchema`, JSON Schema) : il est repris
 * TEL QUEL via `Type.Unsafe` — on ne réécrit ni ne « normalise » les arguments
 * d'un outil qu'on ne connaît pas. Un schéma qui n'est pas un objet est REMPLACÉ
 * par un objet libre (`additionalProperties: true`) plutôt que par un schéma
 * invalide qui casserait la session.
 *
 * ⚠️ TROIS COMPORTEMENTS DISTINCTS, à ne jamais confondre :
 *  - résultat normal ⇒ le TEXTE des `content[{type:"text"}]` est rendu ;
 *  - `isError: true` ⇒ le texte est rendu TEL QUEL (pas d'exception) et
 *    l'échec est SIGNALÉ dans le texte : c'est le serveur qui dit que l'outil a
 *    échoué, l'agent doit le lire ;
 *  - erreur de TRANSPORT (délai, 401, 503, réseau) ⇒ message LISIBLE rendu à
 *    l'agent (jamais une exception qui tuerait le tour, jamais un code nu).
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { OutilMcpExpose, PortOutilsMcp } from "../../mcp/decouverte.js";
import { isMcpError, MCP_ERROR_MESSAGES } from "../../mcp/types.js";

/** Détails structurés rendus par l'outil (pastille, journal — jamais le texte brut). */
interface McpToolDetails {
  serveur: string;
  outil: string;
  /** Vrai si le serveur a répondu `isError: true` OU si l'appel n'a pas abouti. */
  echec: boolean;
  /** Code d'échec du transport (`McpError.code`) le cas échéant. */
  code?: string;
}

/** Schéma d'arguments EXPLOITABLE par le SDK : toujours un objet. */
function schemaObjet(inputSchema: unknown): Record<string, unknown> {
  if (
    inputSchema !== null &&
    typeof inputSchema === "object" &&
    !Array.isArray(inputSchema) &&
    (inputSchema as Record<string, unknown>).type === "object"
  ) {
    return inputSchema as Record<string, unknown>;
  }
  return { type: "object", properties: {}, additionalProperties: true };
}

/**
 * TEXTE d'un résultat `tools/call` : concaténation des blocs `text` (dans
 * l'ordre reçu), séparés par une ligne vide.
 *
 * Les autres types de contenu (image, ressource) ne sont pas inventés : ils sont
 * ANNONCÉS par leur type, pour que l'agent sache qu'ils existent sans recevoir
 * un contenu qu'il ne comprendrait pas.
 */
function texteDuResultat(
  content: readonly { type?: string; text?: string }[],
  isError: boolean,
): string {
  const morceaux: string[] = [];
  for (const bloc of content) {
    if (typeof bloc.text === "string" && bloc.text !== "") {
      morceaux.push(bloc.text);
      continue;
    }
    const type = typeof bloc.type === "string" ? bloc.type : "inconnu";
    morceaux.push(`[contenu ${type} non textuel, non affiché]`);
  }
  const corps = morceaux.join("\n\n").trim();
  if (corps === "") {
    return isError
      ? "Le serveur MCP a signalé un échec de l'outil, sans message."
      : "Le serveur MCP a répondu un résultat vide.";
  }
  // ⚠️ `isError: true` : le texte du serveur est gardé TEL QUEL, précédé d'une
  // ligne qui dit ce qu'il est — l'agent ne doit pas prendre un échec pour un
  // succès (le SDK ne pose pas de drapeau d'erreur pour nous).
  return isError ? `Échec signalé par l'outil MCP :\n${corps}` : corps;
}

/** Message LISIBLE d'une erreur de transport (le code MCP est déjà en français). */
function messageErreur(error: unknown, serveur: string, outil: string): {
  texte: string;
  code?: string;
} {
  if (isMcpError(error)) {
    return {
      texte:
        `L'appel à l'outil « ${outil} » du serveur MCP « ${serveur} » n'a pas abouti : ` +
        `${error.message}`,
      code: error.code,
    };
  }
  const brut = error instanceof Error ? error.message : String(error);
  return {
    texte:
      `L'appel à l'outil « ${outil} » du serveur MCP « ${serveur} » n'a pas abouti : ` +
      `${brut === "" ? MCP_ERROR_MESSAGES["unreachable"] : brut}`,
  };
}

/**
 * Construit UNE définition d'outil par outil MCP découvert.
 *
 * ⚠️ `port.outils` est FIGÉ au démarrage de l'host : aucune découverte n'a lieu
 * pendant un tour (ni ici, ni ailleurs).
 */
export function createMcpTools(port: PortOutilsMcp): ToolDefinition[] {
  return port.outils.map((outil: OutilMcpExpose) => {
    const nom = outil.nom;
    return defineTool({
      name: nom,
      label: `MCP ${outil.serveur} · ${outil.outil}`,
      description: outil.description,
      promptSnippet: `${nom} — ${outil.description}`,
      // ⚠️ Le schéma du SERVEUR, tel quel (`Type.Unsafe` : aucune réécriture).
      parameters: Type.Unsafe<Record<string, unknown>>(schemaObjet(outil.inputSchema)),
      execute: async (_toolCallId, params) => {
        const args =
          params !== null && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        try {
          const resultat = await port.appeler(outil.serveur, outil.outil, args);
          const details: McpToolDetails = {
            serveur: outil.serveur,
            outil: outil.outil,
            echec: resultat.isError,
          };
          return {
            content: [
              { type: "text", text: texteDuResultat(resultat.content, resultat.isError) },
            ],
            details,
          };
        } catch (error) {
          // ⚠️ ERREUR DE TRANSPORT : jamais une exception — l'agent doit recevoir
          // un message qu'il peut lire et rapporter (timeout, 401, 503, réseau).
          const { texte, code } = messageErreur(error, outil.serveur, outil.outil);
          const details: McpToolDetails = {
            serveur: outil.serveur,
            outil: outil.outil,
            echec: true,
            ...(code !== undefined ? { code } : {}),
          };
          return { content: [{ type: "text", text: texte }], details };
        }
      },
    });
  });
}
