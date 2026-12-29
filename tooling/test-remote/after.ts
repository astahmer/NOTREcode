import { Config, Console, Effect, Path, Schema } from 'effect'
import { Identity, PreflightStamp } from '../preflight/stamp.ts'

/**
 * What a command still does once its runs have ended, and the one function that does it. A command that waits in Node does
 * it at the end of its own process; one that hands its process to hold.pl (detached-main.ts) carries the same data to the
 * process that comes back as `wait <id>`, in the variable `NOTRECODE_TEST_REMOTE_AFTER`. A command with no such data (a
 * plain `wait`) finds nothing and prints nothing, so it never performs another command's ending.
 */
const afterName = 'NOTRECODE_TEST_REMOTE_AFTER'

/** `unit`, `system`, `acceptance` and `typecheck` print what the caller left out, and nothing else. */
const Plain = Schema.TaggedStruct('plain', { left: Schema.optional(Schema.String) })
/** `handover`: the one check named by what it tested. */
const Handover = Schema.TaggedStruct('handover', { tested: Schema.String })
/** `preflight`: the stamp it writes when every run is green, with what the stamp binds. */
const Preflight = Schema.TaggedStruct('preflight', {
  tested: Schema.String,
  identity: Identity,
  steps: Schema.Array(Schema.String),
  full: Schema.Boolean,
  left: Schema.optional(Schema.String),
})
/** Which ending a command has, as a caller gives it before its runs are sent. */
export const Ending = Schema.Union([Plain, Handover, Preflight])
export type Ending = typeof Ending.Type

/**
 * The data of a process that hands itself to hold.pl: the run it waits for now, the ids still to come, the codes collected
 * so far, the note the runs were sent with, and the ending that follows once every run has ended.
 */
export const After = Schema.Struct({
  waiting: Schema.String,
  ids: Schema.Array(Schema.String),
  codes: Schema.Array(Schema.Number),
  note: Schema.optional(Schema.String),
  ending: Ending,
})
export type After = typeof After.Type

const encodeAfter = Schema.encodeEffect(Schema.fromJsonString(After))
const decodeAfter = Schema.decodeUnknownEffect(Schema.fromJsonString(After))

/** The environment entry that hands the data to the process that comes back. */
export const afterFor = (after: After) => encodeAfter(after).pipe(Effect.map(text => ({ [afterName]: text })))

/** The data this process was handed, when it names the run that `wait` is asked for. Another run's data is ignored. */
export const handedFor = Effect.fn('remote tests handed')(function* (id: string) {
  const text = yield* Config.String(afterName).pipe(Config.withDefault(''))
  if (text === '') return undefined
  const after = yield* decodeAfter(text).pipe(Effect.orElseSucceed(() => undefined))

  return after !== undefined && after.waiting === id ? after : undefined
})

/** Exit code of a command whose run is still going (the wait may be asked again): `wait` with its seconds used up, or a silent host. */
export const exitStillRunning = 75

/** Return the first failure, or 75 if a run is still pending and all the others passed. */
export const combine = (codes: ReadonlyArray<number>) => codes.find(code => code !== 0 && code !== exitStillRunning) ?? Math.max(0, ...codes)

/** The ending: its final lines, the stamp a green preflight leaves, and the exit code the command returns. */
export const ending = Effect.fn('remote tests ending')(function* (data: Ending, code: number) {
  const path = yield* Path.Path
  if (data._tag === 'plain') {
    if (data.left !== undefined) yield* Console.log(data.left)

    return code
  }
  if (data._tag === 'handover') {
    yield* Console.error(
      code === 0
        ? `[handover] green on ${data.tested}: name the run id above in the handover mail`
        : `[handover] not green on ${data.tested}. After a fix run the same command again; to repeat it on this same tree add --fresh`,
    )

    return code
  }
  if (data.left !== undefined) yield* Console.log(data.left)
  const root = path.resolve('.')
  const { tested, full } = data
  if (code !== 0) {
    yield* Console.error(
      `[preflight] no stamp for ${tested}: a red that main has too comes from main. After a fix run the same command again; to repeat it on this same tree: node --run test:remote -- preflight${full ? ' --full' : ''} --fresh`,
    )

    return code
  }
  const written = yield* PreflightStamp.write({ root, identity: data.identity, steps: data.steps })
  yield* Console.error(
    written.stamp === undefined
      ? `[preflight] green on ${tested}. No stamp, because main@origin moved to ${written.movedTo.slice(0, 12)} meanwhile. No need to run it again: queue the line, its gate tests it on the new main (only an enqueue with LANDQ_PREFLIGHT_STAMP=enforce asks for a new run).`
      : `[preflight] green: stamped ${path.relative(root, written.stamp)}`,
  )

  return code
})
