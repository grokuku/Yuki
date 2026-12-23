/**
 * OUTIL UNIQUE D'UN SERVEUR MCP EN « AGENT DÉDIÉ » — une définition Pi/SDK par
 * serveur dont la case `agentDedie` est cochée (`mcp.serveurs`, portée `bot`).
 *
 * ⚠️ POURQUOI CE FICHIER EST ICI (et pas dans `src/mcp/`) : la garde de frontière
 * (`tests/pi/boundary.test.ts`, invariant 3) interdit à tout fichier hors
 * `src/pi/**` d'importer le SDK. La DÉCISION (quel serveur, quelle description,
 * quels outils) vit dans `src/mcp/agent-dedie.ts` + `decouverte.ts` ; ce fichier
 * ne fait que la traduire en définition d'outil, et router l'appel par le PORT.
 *
 * ⚠️ LE BOT NE VOIT QUE CE NOM (`agent_mcp_<serveur>`) : les N outils du serveur
 * ne sont ni dans son allowlist, ni dans le bloc `<outils>` de son prompt, ni
 * dans `customTools` du host. Ils vivent dans la session ÉPHÉMÈRE du sous-agent
 * (`src/pi/sdk/mcp-agent-worker.ts`), avec son propre contexte.
 *
 * ⚠️ UN ÉCHEC N'EST JAMAIS UNE EXCEPTION : le sous-agent en échec, un délai ou
 * une annulation rendent un TEXTE LISIBLE à l'agent (comme `mcp-tools.ts`), sinon
 * un tour entier mourrait pour un sous-agent indisponible.
 */

import { defineTool, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { PortAgentMcp, ResultatAgentMcp } from "../../mcp/agent-dedie.js";

/** Détails structurés rendus par l'outil (pastille, journal — jamais le texte brut). */
interface AgentMcpToolDetails {
  serveur: string;
  /** Vrai si le sous-agent n'a pas abouti (échec, délai, annulation). */
  echec: boolean;
  code?: string;
}

/**
 * Session légère qui exécute l'appel : elle sert de `lightSessionId` au sous-agent
 * (corrélation, journal) — jamais son propre identifiant éphémère.
 */
function sessionIdDuContexte(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId();
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Message LISIBLE d'un échec de sous-agent (jamais vide, jamais un code nu). */
function texteEchec(serveur: string, resultat: ResultatAgentMcp): string {
  const corps = resultat.texte.trim();
  if (corps !== "") return corps;
  return (
    `L'agent dédié au serveur MCP « ${serveur} » n'a pas rendu de résultat. ` +
    "La demande n'a pas abouti : dis-le, sans inventer ce qui s'est passé."
  );
}

/**
 * Construit UNE définition d'outil par agent MCP dédié (`PortAgentMcp`).
 *
 * ⚠️ `agents` est FIGÉ au démarrage de l'host (la découverte MCP a eu lieu là) :
 * aucune découverte n'a lieu pendant un tour.
 */
export function createAgentMcpTools(agents: readonly PortAgentMcp[]): ToolDefinition[] {
  return agents.map((agent) => {
    const nom = agent.nom;
    return defineTool({
      name: nom,
      label: `Agent MCP ${agent.serveur}`,
      // ⚠️ La DESCRIPTION dit ce que le serveur sait faire (GROUPES d'outils
      // annoncés par `tools/list`, jamais les N noms) : c'est elle qui permet au
      // modèle de décider QUAND appeler cet outil.
      description: agent.description,
      promptSnippet: `${nom} — ${agent.description}`,
      parameters: Type.Unsafe<Record<string, unknown>>({
        type: "object",
        properties: {
          demande: {
            type: "string",
            description:
              "Ce que tu veux obtenir du serveur, en langage naturel (le sous-agent " +
              "choisira les outils et leurs arguments).",
          },
          contexte: {
            type: "string",
            description:
              "Faits utiles déjà connus (identifiants, chemins, valeurs) : le sous-agent " +
              "ne voit PAS la conversation.",
          },
        },
        required: ["demande"],
        additionalProperties: false,
      }),
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const brut =
          params !== null && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        const demande =
          typeof brut.demande === "string" ? brut.demande.trim() : "";
        const contexte =
          typeof brut.contexte === "string" ? brut.contexte.trim() : "";
        if (demande === "") {
          const details: AgentMcpToolDetails = {
            serveur: agent.serveur,
            echec: true,
            code: "demande_vide",
          };
          return {
            content: [
              {
                type: "text",
                text:
                  `Aucune demande n'a été transmise à l'agent dédié au serveur MCP ` +
                  `« ${agent.serveur} » : écris dans « demande » ce que tu veux obtenir.`,
              },
            ],
            details,
          };
        }
        const sessionId = sessionIdDuContexte(ctx);
        try {
          const resultat = await agent.executer(demande, {
            ...(contexte !== "" ? { contexte } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          const details: AgentMcpToolDetails = {
            serveur: agent.serveur,
            echec: resultat.echec,
          };
          return {
            content: [
              {
                type: "text",
                text: resultat.echec
                  ? texteEchec(agent.serveur, resultat)
                  : resultat.texte,
              },
            ],
            details,
          };
        } catch (error) {
          // ⚠️ Filet : l'exécuteur ne devrait pas lever (il rend un résultat), mais
          // un tour ne doit JAMAIS mourir sur un sous-agent indisponible.
          const cause = error instanceof Error ? error.message : String(error);
          const details: AgentMcpToolDetails = {
            serveur: agent.serveur,
            echec: true,
          };
          return {
            content: [
              {
                type: "text",
                text:
                  `L'agent dédié au serveur MCP « ${agent.serveur} » n'a pas pu exécuter ` +
                  `la demande : ${cause === "" ? "cause inconnue" : cause}`,
              },
            ],
            details,
          };
        }
      },
    });
  });
}
