import { Context, Effect, Layer, Ref } from 'effect'
import { CliSettings, type CliSettingsShape } from './settings.ts'

/** Where a command writes. A service so tests collect the text instead of the process streams. */
export interface OutputShape {
  /** Writes raw text to stdout (streamed model deltas depend on this: no newline is added). */
  readonly write: (text: string) => Effect.Effect<void>
  readonly line: (text?: string) => Effect.Effect<void>
  /** A diagnostic line on stderr: run lifecycle, tool calls, progress. stdout carries the result only. */
  readonly status: (text?: string) => Effect.Effect<void>
  /** Raw text to stderr (the REPL's prompt and approval card, which must never mix into piped results). */
  readonly diagnostic: (text: string) => Effect.Effect<void>
}

export class Output extends Context.Service<Output, OutputShape>()('notrecode/cli/Output') {}

/** An `OutputShape` over two sinks a caller owns: the process streams, or a buffer it reads back. */
export const makeOutput = (write: (text: string) => Effect.Effect<void>, diagnostic: (text: string) => Effect.Effect<void>): OutputShape => ({
  write,
  line: text => write(text === undefined ? '\n' : `${text}\n`),
  status: text => diagnostic(text === undefined ? '\n' : `${text}\n`),
  diagnostic,
})

/** What `bufferedOutput` answers: its layer, and the text each stream collected. */
interface BufferedOutput {
  readonly layer: Layer.Layer<Output>
  /** stdout and stderr interleaved in write order: the command's whole transcript. */
  readonly text: Effect.Effect<string>
  readonly stdout: Effect.Effect<string>
  readonly stderr: Effect.Effect<string>
}

/**
 * Output a caller holds instead of printing: what a command that owns the screen opens while something behind it writes
 * (`notre tui`'s first frame hides a boot that prints), and what a test collects a command's text in.
 */
export const bufferedOutput = Effect.gen(function* () {
  const chunks = yield* Ref.make<ReadonlyArray<{ readonly stream: 'stdout' | 'stderr'; readonly text: string }>>([])

  const push = (stream: 'stdout' | 'stderr') => (text: string) => Ref.update(chunks, current => [...current, { stream, text }])
  const joined = (stream?: 'stdout' | 'stderr') =>
    Effect.map(Ref.get(chunks), parts =>
      parts
        .filter(part => stream === undefined || part.stream === stream)
        .map(part => part.text)
        .join(''),
    )

  return {
    layer: Layer.succeed(Output, makeOutput(push('stdout'), push('stderr'))),
    text: joined(),
    stdout: joined('stdout'),
    stderr: joined('stderr'),
  } satisfies BufferedOutput
})

/** Pretty JSON for unary results; operation outputs are already JSON-encodable (the kernel encoded them). */
const prettyJson = <A>(value: A) => JSON.stringify(value, null, 2)

/**
 * Which presentation this invocation asked for, decided once for every result: JSON wins over quiet (a script asked for
 * data, and `--quiet` only hides human success), and quiet wins over human. Raw writes, diagnostics and the error path
 * read neither, so a quiet run still shows a failure on stderr.
 */
type OutputMode = 'json' | 'quiet' | 'human'

const outputMode = (settings: CliSettingsShape): OutputMode => (settings.json ? 'json' : settings.quiet ? 'quiet' : 'human')

/**
 * Prints a unary result: with `--json` the bare value (what `jq` sees is the operation's contract, no wrapper);
 * otherwise the command's human rendering, which `--quiet` suppresses.
 */
export const render = Effect.fn('cli-plugin render')(function* <E, R, A>(value: A, human: Effect.Effect<void, E, R>): Effect.fn.Return<void, E, R | Output> {
  const mode = outputMode(yield* CliSettings)
  const out = yield* Output
  if (mode === 'json') return yield* out.line(prettyJson(value))
  if (mode === 'quiet') return
  return yield* human
})

/** One stream element: a compact JSON line with `--json` (JSONL), the human rendering otherwise, and nothing when quiet. */
export const renderElement = Effect.fn('element render')(function* <E, R, A>(
  value: A,
  human: Effect.Effect<void, E, R>,
): Effect.fn.Return<void, E, R | Output> {
  const mode = outputMode(yield* CliSettings)
  const out = yield* Output
  if (mode === 'json') return yield* out.line(JSON.stringify(value))
  if (mode === 'quiet') return
  return yield* human
})
