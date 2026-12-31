/**
 * The MCP plugin's operation list, which the contract loaders read here by name. The contracts live one module per
 * audience under `./contracts/`, each its own package subpath: the browser SDK imports `tools.search` and `events.*` from
 * theirs, so its bundle never holds the tool-calling and server-management contracts (the SDK budget, M65).
 */
import { toolsExposed, toolsList } from '@notrecode/runtime-contracts/exposure'
import { eventsPublish, eventsRecent, eventsWatch } from './contracts/events.ts'
import { toolsSearch } from './contracts/search.ts'
import {
  mcpApprovalsGrant,
  mcpApprovalsList,
  mcpApprovalsRevoke,
  mcpServersAdd,
  mcpServersConfig,
  mcpServersDisable,
  mcpServersEnable,
  mcpServersList,
  mcpServersSignIn,
  mcpServersSignInComplete,
  mcpServersSignOut,
  mcpServersRefresh,
  mcpServersRemove,
  mcpServersRestore,
} from './contracts/servers.ts'
import { toolsCall, toolsDescribe, toolsIds, toolsSurface } from './contracts/tools.ts'

export const operations = [
  toolsExposed,
  toolsList,
  toolsIds,
  toolsSearch,
  toolsDescribe,
  toolsCall,
  toolsSurface,
  mcpServersAdd,
  mcpServersList,
  mcpServersRemove,
  mcpServersRestore,
  mcpServersDisable,
  mcpServersEnable,
  mcpServersRefresh,
  mcpServersConfig,
  mcpServersSignIn,
  mcpServersSignInComplete,
  mcpServersSignOut,
  mcpApprovalsGrant,
  mcpApprovalsList,
  mcpApprovalsRevoke,
  eventsWatch,
  eventsRecent,
  eventsPublish,
] as const

/**
 * What a plugin file gets for `@notrecode/mcp/contracts` (the plugin API, docs/guide/plugin-author.md): every contract the
 * per-audience modules define, as one namespace. The plugin API loaders call it, and an isolated child that imports this
 * file asks its `load` as it asks a bundle's `plugin-api.mjs` (`isolate-runner.ts`), so a plugin keeps importing any MCP
 * contract from that one specifier.
 */
export const load = async () => ({
  ...(await import('./contracts/events.ts')),
  ...(await import('./contracts/search.ts')),
  ...(await import('./contracts/servers.ts')),
  ...(await import('./contracts/tools.ts')),
  operations,
})
