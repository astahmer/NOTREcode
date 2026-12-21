/**
 * The MCP plugin's operation contracts. Only re-exports, one module per audience: the browser SDK needs `tools.search`
 * and `events.*` only, so with `"sideEffects": false` a bundler leaves the tool-calling and server-management contracts
 * out of its bundle (the SDK budget, M65).
 */
export * from './contracts/events.ts'
export * from './contracts/search.ts'
export * from './contracts/servers.ts'
export * from './contracts/tools.ts'
