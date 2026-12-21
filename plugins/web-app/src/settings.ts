import { Schema } from 'effect'

/**
 * `plugins.builtin.web-app.config`: nothing to set yet. The servers this installation signs into are
 * `plugins.builtin.paired-servers.config`; how a browser signs in to this server is `plugins.builtin.web-auth.config`.
 */
export const WebAppOptions = Schema.Struct({})
