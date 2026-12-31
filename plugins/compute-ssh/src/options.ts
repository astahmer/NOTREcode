import { SshTarget } from '@notrecode/compute/contracts'
import { Schema } from 'effect'

export const SshHost = Schema.Struct({
  ...SshTarget.fields,
  /** `spec.region` picks hosts with this region. */
  region: Schema.optionalKey(Schema.String),
  /**
   * The worker command on the host, as shell words; `{url}` becomes the coordinator URL. Default
   * `["notre", "worker", "join", "{url}"]`; the adapter appends `--id`, `--home`, `--slots`, `--tools`, `--labels`.
   */
  workerCommand: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /** A shell line run once per machine before the worker starts (installing `notre`, warming a cache). */
  installCommand: Schema.optionalKey(Schema.String),
  /** Where machine directories go on the host. Default `.notrecode-compute` under the login directory. */
  homeRoot: Schema.optionalKey(Schema.String),
  /** Micro-dollars per hour this host is billed at while a machine runs on it. Default 0. */
  costMicrosPerHour: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type SshHost = typeof SshHost.Type

export const SshComputeOptions = Schema.Struct({
  /** Absolute path of the ssh client (`/usr/bin/ssh`). A bare name is refused: PATH lookups are not trusted here. */
  sshPath: Schema.optionalKey(Schema.String).annotate({
    description: 'Absolute path of the ssh client (`/usr/bin/ssh`). A bare name is refused: PATH lookups are not trusted here.',
  }),
  hosts: Schema.optionalKey(Schema.Array(SshHost)).annotate({
    description: 'The ssh machines machines run on: target, region, worker and install commands, home folder and hourly cost.',
  }),
  /** Seconds ssh waits to connect. Default 10. */
  connectTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
    description: 'Seconds ssh waits to connect to a machine. Default 10.',
  }),
  /** Tools the worker advertises. Default `node`. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Tools the worker on an ssh machine advertises. Default `node`.' }),
})
export type SshComputeOptions = typeof SshComputeOptions.Type
