import { WebServer } from '@notrecode/runtime-contracts/servers'
import { Schema } from 'effect'

/**
 * `plugins.builtin.paired-servers.config`: the servers this installation signs into. Every field has a default, so `{}` works.
 * How a browser signs in to this server is `plugins.builtin.web-auth.config`.
 */
export const PairedServersOptions = Schema.Struct({
  /** Servers shown by `web.servers` and reached by `web.open` (`notre web open <name>`). */
  servers: Schema.optionalKey(Schema.Array(WebServer).check(Schema.isMaxLength(32))).annotate({
    description: 'Servers shown by `web.servers` and reached by `web.open` (`notre web open <name>`).',
  }),
  serverThreads: Schema.optionalKey(Schema.Boolean).annotate({
    description: "List the paired servers' threads beside this server's own and open them here; on unless set to false.",
  }),
})
export type PairedServersOptions = typeof PairedServersOptions.Encoded
