/**
 * The whole `Schema` a plugin gets: a module as `api.Schema`, a prebuilt island as its `effect` import. The build gives
 * this file a copy of its own (`pluginModuleSchema`, apps/web/src/vite-config.ts), fetched with the first such plugin a
 * page opens: handing out the page's own module kept every schema Effect has in the page's first load. A schema of one
 * copy works in the other: Effect knows its schemas by a mark on them, not by their class.
 */
export { Schema } from 'effect'
