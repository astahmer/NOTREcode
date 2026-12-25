import { Match, Option, Schema } from 'effect'

/**
 * What a keeper says about its own log (`line-log.ts`), as a line of its own among the CLI's: numbered, kept and
 * acknowledged like any other, so the thread hears it whoever reads the session next, and a server that does not know it
 * reads nothing in it.
 */
const LogState = Schema.Union([
  /** A write failed: `lines` lines (`bytes` of text) are only in the keeper's memory until one succeeds. */
  Schema.TaggedStruct('Unwritten', { lines: Schema.Int, bytes: Schema.Int, reason: Schema.String }),
  /** Every line is in the log again. */
  Schema.TaggedStruct('Written', {}),
  /** The log no longer held the lines `from` to `to` when a server asked for them. Stands in the place of the first. */
  Schema.TaggedStruct('Lost', { from: Schema.Int, to: Schema.Int }),
])
type LogState = typeof LogState.Type

const LogLine = Schema.Struct({ event: Schema.Literal('keeper-log'), log: LogState })
const encode = Schema.encodeSync(Schema.fromJsonString(LogLine))
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(LogLine))

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

const textOf = Match.type<LogState>().pipe(
  Match.tagsExhaustive({
    Unwritten: log =>
      `The output of this session cannot be saved to disk (${log.reason}). ${log.lines === 0 ? 'What it prints next is' : log.lines === 1 ? '1 line is' : `${log.lines} lines are`} kept in memory only (${megabytes(log.bytes)}). Nothing is missing while the session runs, but its memory grows until the disk has room, and what is not saved is lost if the computer stops. Free some disk space: saving is tried again every few seconds.`,
    Written: () => 'The output of this session is saved to disk again. Nothing was lost.',
    Lost: log =>
      `${log.to - log.from + 1} lines of this session's output could not be read back: its log was changed or cut off by something other than NOTREcode. The agent still has them in its own session, so you can ask it to repeat what is missing.`,
  }),
)

export class LogNotice {
  static readonly line = (log: LogState): string => encode({ event: 'keeper-log', log })

  /** What the person reads for a keeper's own line; None for a line of the CLI. */
  static readonly read = (line: string): Option.Option<string> =>
    line.startsWith('{"event":"keeper-log"') ? Option.map(decode(line), ({ log }) => textOf(log)) : Option.none()
}
