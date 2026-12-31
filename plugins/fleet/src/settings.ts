import { Schema } from 'effect'

/** `plugins.builtin.fleet.config`: how workers reach the coordinator the server profile hosts, and how it treats them. */
export const FleetSettings = Schema.Struct({
  /** Where the coordinator listens for workers. Default `127.0.0.1` and a free port (`fleet.enroll` reports the url). */
  listen: Schema.optionalKey(
    Schema.Struct({
      host: Schema.optionalKey(Schema.NonEmptyString),
      port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }))),
    }),
  ),
  /** A worker silent this long loses its lease. Default 10 s. */
  leaseTtlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 3_600_000 }))),
  /** How often workers heartbeat. Default 1 s; keep it well under the lease. */
  heartbeatMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 600_000 }))),
  /**
   * The default limit of a `fleet.run` or `fleet.exec` command when the caller names none. Default two minutes; a caller
   * that knows it needs longer (an agent turn on a worker) passes its own.
   */
  commandTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }))),
  /**
   * How `tests.run` starts each test file, here and on a worker: the program, then its arguments, where every element's
   * `{file}` becomes the test path relative to the workspace snapshot root. No shell. Unset runs `node <file>`.
   */
  testCommand: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.String).check(
      Schema.makeFilter(
        (command: ReadonlyArray<string>) =>
          command.some(part => part.includes('{file}')) || 'a test command needs a "{file}" element, for example ["pnpm", "exec", "vitest", "run", "{file}"]',
      ),
    ),
  ),
  /**
   * A worker reporting less free disk than this takes no new work. Default 8192 (8 GiB): the snapshot it would receive
   * must fit on its volume, or the program fails somewhere inside itself instead of at admission. A worker that reports
   * no reading (an older build, a platform this one cannot measure) is still admitted, and `notre fleet workers` shows a
   * dash where its reading would be.
   */
  minFreeDiskMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * How long a host that was connected may be away before the owner gets one notice with the reason and the command that
   * brings it back. Default five minutes; 0 sends none. A paused or drained host is away on purpose and sends none.
   */
  awayNoticeMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 604_800_000 }))).annotate({
    description: 'How long a connected machine may be away before its owner gets a notification, in milliseconds; 0 sends none.',
    default: 300_000,
  }),
  /** Whether a worker keeps each workspace's folder between `fleet.run` commands, so the next one sends only what changed. */
  keepFolders: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Workers keep the folder of a workspace ready between commands: only changes are sent, and node_modules stays.',
    default: true,
  }),
  /** Reading a machine's tools starts a few `--version` commands there, never while a landing or a test run uses it. */
  toolCheckMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 43_200 }))).annotate({
    description:
      'How often the tools of each connected machine are read again on their own, in minutes. 0 reads them only when a person opens or checks a machine.',
    default: 360,
  }),
  /** One slow machine must not hold back the thread list, which counts the processes of every machine. */
  processListWaitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60_000 }))).annotate({
    description:
      'The longest a list of processes waits for the machines that run some, all together, in milliseconds; after it the last known ones are shown with their age.',
    default: 250,
  }),
})
export type FleetSettings = typeof FleetSettings.Type
