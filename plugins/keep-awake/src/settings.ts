import { Schema } from 'effect'

/** One operation whose call means this machine is doing work, and the words the status uses for it. */
export interface KeepAwakeWatch {
  readonly operation: string
  readonly label: string
}

/** What makes a machine stay awake: a run driven here, and work fanned out to fleet workers. */
export const defaultWatched: ReadonlyArray<KeepAwakeWatch> = [
  // Every durable run this process drives: an agent turn (`agent.turn`), a `notre serve` run resumed after a restart.
  { operation: 'runs.drive', label: 'a run in flight' },
  // A command on a fleet worker, a program streamed on one: the controller waits while the worker runs.
  { operation: 'fleet.run', label: 'a command on a fleet worker' },
  { operation: 'fleet.exec', label: 'a program streamed on a fleet worker' },
  // A test run split across workers, and the shards it waits on.
  { operation: 'tests.run', label: 'a test run across workers' },
]

const Millis = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

/** Detecting a host sleep from the gap between wall time and monotonic time, and telling running agent threads. */
export const SleepWatchSettings = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Watch for machine sleeps and tell running agent threads in their next step. Default true.',
  }),
  intervalMs: Schema.optionalKey(Millis(1_000, 3_600_000)).annotate({ description: 'How often both clocks are sampled, in milliseconds. Default 30 s.' }),
  thresholdMs: Schema.optionalKey(Millis(1_000, 86_400_000)).annotate({
    description: 'A wall-minus-monotonic gap at or above this many milliseconds is a sleep. Default 60 s.',
  }),
  noticeMs: Schema.optionalKey(Millis(1_000, 86_400_000)).annotate({
    description: 'How long a resumption stays a pending reminder for the next model step of running threads. Default 10 minutes.',
  }),
})
export type SleepWatchSettings = typeof SleepWatchSettings.Type

/** What `plugins.builtin.keep-awake.config` holds. */
export const KeepAwakeSettings = Schema.Struct({
  /** `auto` (default): hold only while a run, a fleet command or a test run is in flight; `on`: the whole process, on a Mac on AC power only; `off`: never. */
  mode: Schema.optionalKey(Schema.Literals(['auto', 'on', 'off'])).annotate({
    description:
      '`auto` (default) holds only while a run, a fleet command or a test run is in flight here, so a one-shot query holds nothing; `on` keeps the machine awake for the whole process, and a Mac on battery only while such work runs; `off` never holds.',
  }),
  /** Also keep the display awake. Default false. */
  keepDisplayAwake: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Also keep the display awake. Default false: only idle sleep is prevented.' }),
  /** macOS: also prevent system sleep, which `caffeinate -s` applies on AC power. Default false. */
  systemSleepOnAc: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'macOS only: also prevent system sleep, which `caffeinate -s` applies on AC power. Default false.',
  }),
  /** The operations whose call means this machine is doing work: their ids, with the words the status shows. */
  watched: Schema.optionalKey(Schema.Array(Schema.Struct({ operation: Schema.NonEmptyString, label: Schema.NonEmptyString }))).annotate({
    description: `The operations whose call means this machine is doing work, by id, with the words keepAwake.status shows. Default: ${defaultWatched.map(watch => watch.operation).join(', ')}.`,
  }),
  /** The programs to run instead of the ones on PATH, by platform: `caffeinate` (macOS), `systemdInhibit` (Linux), `powershell` (Windows). */
  commands: Schema.optionalKey(
    Schema.Struct({
      caffeinate: Schema.optionalKey(Schema.NonEmptyString),
      systemdInhibit: Schema.optionalKey(Schema.NonEmptyString),
      powershell: Schema.optionalKey(Schema.NonEmptyString),
    }),
  ).annotate({
    description: 'The programs to run instead of the ones on PATH, by platform: `caffeinate` (macOS), `systemdInhibit` (Linux), `powershell` (Windows).',
  }),
  /** Detecting host sleeps and telling running agent threads. On by default. */
  sleepWatch: Schema.optionalKey(SleepWatchSettings).annotate({
    description: 'Detect a machine sleep (wall time running ahead of monotonic time) and remind running agent threads after it. On by default.',
  }),
})
export type KeepAwakeSettings = typeof KeepAwakeSettings.Type
