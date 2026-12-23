import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { Effect, Schema, Stream } from 'effect'
import type { Socket } from 'effect/socket'

/**
 * The keeper's contract (plans/03-harness.md, zero-downtime restart): a small process per external CLI turn owns the CLI
 * child and every line it printed, so the server that drives the turn can go away and another one re-attaches. The
 * server hands it a `KeeperSpec` on stdin; the keeper answers on a loopback port named in its record file, guarded by a
 * token only that file holds. Frames are JSON, one per line.
 */

const Owner = Schema.Struct({ home: Schema.String, pid: Schema.Int })

export const KeeperSpec = Schema.Struct({
  runId: Schema.String,
  binary: Schema.String,
  args: Schema.Array(Schema.String),
  /**
   * The niceness the keeper starts its CLI at (`LaunchPriority`), resolved by the server that wrote the spec, so the CLI
   * and every command it starts run below the owner's apps; null starts it at the keeper's own priority.
   */
  launchPriority: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  cwd: Schema.String,
  /** The CLI's whole environment, credentials included: it travels on the keeper's stdin, never through a file. */
  env: Schema.Record(Schema.String, Schema.String),
  /** Where the keeper writes its `KeeperRecord`; it removes the file when it exits. */
  record: Schema.String,
  /**
   * Where the keeper appends every line, acknowledgement and the CLI's end (`SpoolEntry`), before any server sees them.
   * It is removed only on `Done`, which a server sends once the turn's receipt is stored: a keeper that leaves without
   * one leaves its spool for the next drive (or the boot sweep) to settle the turn from.
   */
  spool: Schema.String,
  owner: Owner,
  /** How long the keeper waits for a server with nobody attached: then it stops the CLI and exits (golden rule 13). */
  attachTimeoutMs: Schema.Int,
  /** Directories the turn made for this CLI (pictures, an instructions scope); the keeper removes them when it exits. */
  cleanup: Schema.Array(Schema.String),
  /** The account the CLI runs on, given back to the server that re-attaches. */
  account: Schema.NullOr(Schema.String),
  /**
   * A warm session (a Claude Code that answers many turns on one stdin) instead of one turn: the keeper then outlives
   * each turn, and stops its CLI only once nobody attached for `idleMs` (closing its stdin), never while a background task
   * of the CLI runs, unless that lasts past `backgroundPinMs`. A CLI that waits for an answer is stopped once nobody
   * attached for `unansweredMs`.
   */
  session: Schema.NullOr(
    Schema.Struct({ idleMs: Schema.Int, backgroundPinMs: Schema.Int, unansweredMs: Schema.Int, threadId: Schema.optionalKey(Schema.String) }),
  ),
})
export type KeeperSpec = typeof KeeperSpec.Type

/**
 * How a keeper that never listened exits. The code is all the server gets: a keeper outlives the server that started it,
 * so it holds no pipe to it, and an error text could quote the spec's credentials.
 */
export const keeperStartExits = { spec: 64, listen: 69, record: 73 } as const

export const KeeperRecord = Schema.Struct({
  runId: Schema.String,
  pid: Schema.Int,
  port: Schema.Int,
  token: Schema.String,
  childPid: Schema.NullOr(Schema.Int),
  owner: Owner,
  account: Schema.NullOr(Schema.String),
  /** A warm session's background tasks running now, and how many of them only poll (`BackgroundTasks`). */
  background: Schema.optionalKey(Schema.Struct({ tasks: Schema.Int, polls: Schema.Int })),
  /** A warm session's thread, whatever id its launch hashed into: a server whose launch differs still finds it. */
  threadId: Schema.optionalKey(Schema.String),
  /** A warm session's CLI took a user line it has not answered yet. */
  answering: Schema.optionalKey(Schema.Boolean),
  /** The process groups of the tools a warm session's CLI runs now, as last seen (`ToolGroups`). */
  toolGroups: Schema.optionalKey(Schema.Array(Schema.Int)),
})
export type KeeperRecord = typeof KeeperRecord.Type

/**
 * One line of a keeper's end log, beside its record: the keeper appends it when it ends its CLI, naming what ended it
 * (`Kill`, `Done` or `EndInput` from a server, the session's idle, background-pin or unanswered timer, an abandoned turn, or the CLI
 * exiting itself) and, for a frame, the caller's pid from `Hello`. Unlike the spool it outlives the record, so a lost
 * CLI can be attributed after the fact.
 */
export const KeeperEnd = Schema.Struct({
  runId: Schema.String,
  keeper: Schema.Int,
  cause: Schema.Literals(['kill', 'done', 'end-input', 'idle', 'background-pin', 'unanswered', 'abandoned', 'cli-exit', 'never-launched']),
  by: Schema.optionalKey(Schema.Int),
  at: Schema.Number,
})
export type KeeperEnd = typeof KeeperEnd.Type
export const encodeKeeperEnd = Schema.encodeSync(Schema.fromJsonString(KeeperEnd))
export const decodeKeeperEnd = Schema.decodeUnknownOption(Schema.fromJsonString(KeeperEnd))

/**
 * What a server sends: who it is and the last line it already has, then `Launch` once it durably recorded that the CLI
 * may start (the keeper starts it on the first one, with the CLI's first input, and closes that input when `end` says
 * so), `Write` for a later stdin line (a permission answer, a message) and `EndInput` to close it, an ack per line
 * handled, a kill, or done. Only the newest attached server may write: an older one's frames are ignored.
 */
const ClientFrame = Schema.Union([
  /** `after` null reads only the lines printed from now on: a warm session's next turn, not the ones it answered before. */
  /** `control` false is a reader only (a wake turn or a background watcher): it never takes stdin control from a turn. */
  Schema.TaggedStruct('Hello', {
    token: Schema.String,
    after: Schema.NullOr(Schema.Int),
    control: Schema.optionalKey(Schema.Boolean),
    /** The calling server's pid: the keeper's end log names who sent `Kill`, `EndInput` or `Done`. Optional: an old server sends none and an old keeper ignores it. */
    pid: Schema.optionalKey(Schema.Int),
  }),
  Schema.TaggedStruct('Launch', { input: Schema.NullOr(Schema.String), end: Schema.Boolean }),
  Schema.TaggedStruct('Write', { text: Schema.String }),
  Schema.TaggedStruct('EndInput', {}),
  Schema.TaggedStruct('Ack', { seq: Schema.Int }),
  Schema.TaggedStruct('Kill', {}),
  Schema.TaggedStruct('Done', {}),
])

/**
 * What the keeper sends: the last line a server acknowledged and the CLI's pid (null before any `Launch`), `Launched`
 * once a CLI it started on a `Launch` runs (null when it could not start), every stdout line in order, then how the CLI
 * ended.
 */
export const KeeperFrame = Schema.Union([
  Schema.TaggedStruct('Welcome', { acked: Schema.Int, childPid: Schema.NullOr(Schema.Int), printed: Schema.Int }),
  Schema.TaggedStruct('Launched', { childPid: Schema.NullOr(Schema.Int) }),
  Schema.TaggedStruct('Line', { seq: Schema.Int, text: Schema.String }),
  Schema.TaggedStruct('Exit', {
    lines: Schema.Int,
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
    stderr: Schema.Array(Schema.String),
    /** Somebody asked for this end (a stop, a closed stdin, a timer): the CLI did not end by itself. */
    asked: Schema.optionalKey(Schema.Boolean),
  }),
])
export type KeeperFrame = typeof KeeperFrame.Type

const encoder = new TextEncoder()

/**
 * One connection as text lines: what arrives, split on newlines (a closed socket ends the stream), and a writer for one
 * line. Bound to the caller's scope, like the socket's own reader and writer.
 */
export const socketLines = Effect.fn('keeper socket open')(function* (socket: Socket.Socket) {
  const reader = yield* socket.reader.pipe(
    Effect.mapError(
      error =>
        new ExternalAgentFailure({
          message: `the keeper socket could not open: ${String(error)}`,
          hint: 'Retry the run. If it keeps failing, look for `notre keeper` processes left running, or run `notre doctor`.',
        }),
    ),
  )
  const writer = yield* socket.writer

  const lines = Stream.fromEffectRepeat(reader.pull).pipe(
    Stream.flattenIterable,
    Stream.map(chunk => (typeof chunk === 'string' ? encoder.encode(chunk) : chunk)),
    Stream.decodeText(),
    Stream.splitLines,
    // A peer that closed, reset or went away ends the conversation; the keeper and the server each decide what that means.
    Stream.catchCause(() => Stream.empty),
  )
  return { lines, write: (line: string) => Effect.ignore(writer.write(encoder.encode(`${line}\n`))) }
})

/** One line of a keeper's spool: a CLI stdout line, the highest line a server acknowledged, or how the CLI ended. */
const SpoolEntry = Schema.Union([
  Schema.TaggedStruct('Line', { seq: Schema.Int, text: Schema.String }),
  Schema.TaggedStruct('Ack', { seq: Schema.Int }),
  Schema.TaggedStruct('Exit', { exitCode: Schema.NullOr(Schema.Int), signal: Schema.NullOr(Schema.String), stderr: Schema.Array(Schema.String) }),
])
export type SpoolEntry = typeof SpoolEntry.Type
export const encodeSpoolEntry = Schema.encodeSync(Schema.fromJsonString(SpoolEntry))
export const decodeSpoolEntry = Schema.decodeUnknownOption(Schema.fromJsonString(SpoolEntry))

export const encodeClientFrame = Schema.encodeSync(Schema.fromJsonString(ClientFrame))
export const decodeClientFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ClientFrame))
export const encodeKeeperFrame = Schema.encodeSync(Schema.fromJsonString(KeeperFrame))
export const decodeKeeperFrame = Schema.decodeUnknownOption(Schema.fromJsonString(KeeperFrame))
export const encodeKeeperSpec = Schema.encodeSync(Schema.fromJsonString(KeeperSpec))
export const decodeKeeperRecord = Schema.decodeUnknownOption(Schema.fromJsonString(KeeperRecord))
export const encodeKeeperRecord = Schema.encodeSync(Schema.fromJsonString(KeeperRecord))
