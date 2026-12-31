import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** The tool that keeps the machine awake, by platform: `caffeinate` (macOS), `systemd-inhibit` (Linux), PowerShell's `SetThreadExecutionState` (Windows), or `none`. */
export const InhibitorKind = Schema.Literals(['caffeinate', 'systemd-inhibit', 'powershell', 'none'])
export type InhibitorKind = typeof InhibitorKind.Type

/**
 * One piece of work this machine is doing right now, as the status shows it: the plugin's own label for the kind of
 * work, and the run, worker or thread it belongs to. Never a command line, an environment or a path.
 */
export const KeepAwakeHolder = Schema.Struct({
  key: Schema.String,
  /** What the work is, in user terms: `a run in flight`, `a command on a fleet worker`. */
  label: Schema.String,
  /** The operation the work calls (`runs.drive`, `fleet.run`, …). */
  operation: Schema.String,
  /** The run, worker or thread id it belongs to; null when the operation's input names none. */
  subject: Schema.NullOr(Schema.String),
  /** Epoch milliseconds the work started holding. */
  since: Schema.Int,
})
export type KeepAwakeHolder = typeof KeepAwakeHolder.Type

export const KeepAwakeStatus = Schema.Struct({
  /** False when the plugin is off or the machine has no inhibitor: no work holds anything. */
  enabled: Schema.Boolean,
  /** True while one OS sleep inhibitor is held. */
  inhibited: Schema.Boolean,
  /** The tool this machine would hold, by name. */
  inhibitor: InhibitorKind,
  /** Whether the display is kept awake too (`keepDisplayAwake`). */
  keepDisplayAwake: Schema.Boolean,
  /** Why the last hold could not start, with the recovery hint; null when it worked or was not tried. */
  unavailable: Schema.NullOr(Schema.String),
  /** The work holding the inhibitor, oldest first. Empty means nothing holds it. */
  holders: Schema.Array(KeepAwakeHolder),
})
export type KeepAwakeStatus = typeof KeepAwakeStatus.Type

export const keepAwakeStatus = defineOperation({
  id: 'keepAwake.status',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What keeps this machine awake right now: the OS inhibitor notrecode holds, and the work holding it (a run in flight, a fleet command, a test run), oldest first. Empty holders mean nothing holds it; `unavailable` says why the platform tool could not start.',
  input: Schema.Struct({}),
  output: KeepAwakeStatus,
})

export const keepAwakeWatch = defineOperation({
  id: 'keepAwake.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description:
    'What `keepAwake.status` answers, once on subscribing and again each time the work holding this machine awake starts, ends or is let go: what a live reader follows instead of reading the status on every run event. Read-only.',
  input: Schema.Struct({}),
  output: KeepAwakeStatus,
})

export const keepAwakeRelease = defineOperation({
  id: 'keepAwake.release',
  kind: 'mutation',
  idempotent: true,
  description:
    'Lets this machine sleep now while the work in flight keeps going: the OS inhibitor is released and the work holding it stops holding it. Work that starts after this holds it again. Answers the status that follows; calling it with nothing held changes nothing. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: KeepAwakeStatus,
})
