import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** Internal composition seam; argv can contain private configuration and is never exposed as a tool. */
export const harnessVersionTargets = defineOperation({
  id: 'harness.versionTargets',
  kind: 'query',
  description:
    'The agent CLIs whose version a check reads: agent, protocol, binary and argv. Internal composition seam, never exposed as a tool, because argv can carry private configuration.',
  input: Schema.Struct({}),
  output: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      protocol: Schema.String,
      binary: Schema.String,
      args: Schema.Array(Schema.String),
      /** The CLI versions the protocol's output was recorded on (`ExternalProtocol.testedVersions`), oldest to newest. */
      tested: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
})
