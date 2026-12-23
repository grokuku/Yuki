/**
 * Façade du domaine « serveurs MCP d'un bot » (lots 1-2 livrés).
 *
 *  - `client.ts` : le TRANSPORT MCP Streamable HTTP (POST JSON-RPC 2.0, sans SSE,
 *                  serveur sans état), délais et plafonds bornés, erreurs typées ;
 *  - `types.ts`  : le vocabulaire du transport (requête/réponse JSON-RPC, outils,
 *                  résultat d'appel) et les erreurs `McpError` ;
 *  - `noms.ts`   : le nom d'outil exposé au modèle (`mcp_<serveur>_<outil>`, et
 *                  `agent_mcp_<serveur>` pour un serveur en « agent dédié ») ;
 *  - `agent-dedie.ts` : la case `agentDedie` : description de l'outil unique
 *    (GROUPES d'outils du serveur), consigne et port du sous-agent dédié ;
 *  - `jetons.ts` : le nom du jeton dans le coffre (`YUKI_MCP_<BOT>__<SERVEUR>`) ;
 *  - `decouverte.ts` : la découverte des outils AU DÉMARRAGE (par serveur, jamais
 *    pendant un tour), le TEST d'un serveur à la demande (`testerServeurMcp`,
 *    lot 4 : `initialize` + `tools/list` sans dépendre de l'état du host) et le
 *    port que la façade du host consomme ;
 *  - `preparation.ts` : la règle « capacité `mcp` ouverte ? » et la découverte de
 *    tous les bots à démarrer.
 *
 * ⚠️ Aucun import du SDK Pi ni de `typebox` ici : cette couche ne dépend que de
 * `node:*` et du `fetch` natif. Les DÉFINITIONS d'outils (SDK + typebox) vivent
 * dans `src/pi/sdk/mcp-tools.ts` (seul `src/pi/**` peut importer le SDK).
 */

export {
  DELAI_MCP_DEFAUT_MS,
  MAX_REPONSE_MCP_OCTETS,
  MAX_REQUETE_MCP_OCTETS,
  NOM_CLIENT_MCP,
  PROTOCOLES_CONNUS,
  PROTOCOLE_VERSION_DEFAUT,
  VERSION_CLIENT_MCP,
  creerClientMcp,
  masquerJeton,
  normaliserUrlMcp,
  type ClientMcp,
  type OptionsClientMcp,
} from "./client.js";

export {
  PREFIXE_AGENT_MCP,
  PREFIXE_NOM_OUTIL_MCP,
  nomAgentMcp,
  nomOutilMcp,
  slugOutilMcp,
} from "./noms.js";

export {
  consigneAgentMcp,
  descriptionAgentMcp,
  groupesOutilsMcp,
  type AgentMcpDedie,
  type ExecuteurAgentMcp,
  type GroupeOutilsMcp,
  type OptionsAppelAgentMcp,
  type OutilNommeMcp,
  type PortAgentMcp,
  type ResultatAgentMcp,
} from "./agent-dedie.js";

export {
  BORNE_OUTIL_MCP_SECONDES,
  DELAI_APPEL_OUTIL_MCP_MS,
  DELAI_DECOUVERTE_MCP_MS,
  decouvrirOutilsMcp,
  lireServeursMcp,
  testerServeurMcp,
  type EtatServeurMcp,
  type JournalMcp,
  type OptionsDecouverteMcp,
  type OptionsTestServeurMcp,
  type OutilMcpExpose,
  type PortOutilsMcp,
  type ResultatTestServeurMcp,
  type ServiceMcp,
  type ServeurMcpDeclare,
} from "./decouverte.js";

export {
  CAPACITE_MCP,
  PREPARATION_MCP_VIDE,
  preparerMcpDesBots,
  type BotMcpDeclare,
  type OptionsPreparationMcp,
  type PreparationMcp,
} from "./preparation.js";

export {
  PREFIXE_SECRET_MCP,
  SEPARATEUR_SECRET_MCP,
  nomSecretMcp,
  slugSecretMcp,
} from "./jetons.js";

export {
  MCP_ERROR_MESSAGES,
  McpError,
  isMcpError,
  type McpContenuOutil,
  type McpErreurJsonRpc,
  type McpErrorCode,
  type McpInfoServeur,
  type McpInitialisation,
  type McpOutil,
  type McpReponseJsonRpc,
  type McpRequeteJsonRpc,
  type McpResultatAppel,
} from "./types.js";
