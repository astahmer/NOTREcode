/**
 * The MCP plugin's operation contracts, one module per audience: the browser SDK needs `tools.search` and `events.*`
 * only, so with `"sideEffects": false` a bundler leaves the tool-calling and server-management contracts out of its
 * bundle (the SDK budget, M65). Besides re-exports, only the plugin's operation list, a plain array a bundler drops when
 * nothing reads it, and which the contract loaders find here by name.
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
  mcpServersLogin,
  mcpServersLoginComplete,
  mcpServersLogout,
  mcpServersRefresh,
  mcpServersRemove,
} from './contracts/servers.ts'
import { toolsCall, toolsDescribe, toolsIds, toolsSurface } from './contracts/tools.ts'

export * from './contracts/events.ts'
export * from './contracts/search.ts'
export * from './contracts/servers.ts'
export * from './contracts/tools.ts'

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
  mcpServersDisable,
  mcpServersEnable,
  mcpServersRefresh,
  mcpServersConfig,
  mcpServersLogin,
  mcpServersLoginComplete,
  mcpServersLogout,
  mcpApprovalsGrant,
  mcpApprovalsList,
  mcpApprovalsRevoke,
  eventsWatch,
  eventsRecent,
  eventsPublish,
] as const
