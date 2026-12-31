import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * The `gh` runner every GitHub consumer shares (the backlog's tracker, the Issues backend, the pull requests reader and
 * the PR steward): one spawn per call, a 60 s budget and the output bound. Golden rule 7: it runs the person's own
 * `gh`, never an extracted token. It knows nothing of trackers or plugins; a caller maps the typed failure onto its own.
 */

const maxOutputBytes = 8 * 1024 * 1024
const timeout = Duration.seconds(60)

/** How many characters of a failing program's stderr an error keeps. */
const stderrLimit = 500

/**
 * A program's own words without the credentials they may hold: GitHub tokens and the user part of an address. What `gh`
 * and git print ends up in an error, a span and a page, and none of them may carry a token.
 */
export const withoutCredentials = (text: string): string =>
  text
    .replace(/\b(?:gh[a-z]_\w+|github_pat_\w+)/gu, '[token]')
    .replace(/(authorization:\s*(?:token|bearer|basic)\s+)\S+/giu, '$1[token]')
    .replace(/([a-z][a-z+]*:\/\/)[^@/\s]+@/giu, '$1')

/**
 * Which of the three cases a call ended in:
 * - `CouldNotStart`: the executable is missing or not runnable; `detail` is the platform's words.
 * - `DidNotFinish`: it ran past the 60 s budget and was stopped.
 * - `Exited`: it exited with `exitCode`; `detail` is its stderr without credentials, bounded.
 *
 * `message` is the text a person reads (`gh <verb> exited 1: …`), the same words every caller has always shown.
 * `hint` is the next step for that case, the same for every caller; a caller that names its own next step keeps its own.
 */
export class GithubCliFailed extends Schema.TaggedError<GithubCliFailed>()('GithubCliFailed', {
  reason: Schema.Literals(['CouldNotStart', 'DidNotFinish', 'Exited']),
  command: Schema.String,
  verb: Schema.String,
  exitCode: Schema.optionalKey(Schema.Number),
  detail: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The recovery step of each case, in the words a person runs. */
const hints = {
  CouldNotStart: 'Install the GitHub CLI (https://cli.github.com), then run `gh auth login`.',
  DidNotFinish: 'Check the network and `gh auth status`, then retry.',
  Exited:
    'Run `gh auth status`: it must show a signed-in account with access to the repository. Then run the same gh command in a terminal to see what GitHub says.',
} satisfies Record<GithubCliFailed['reason'], string>

/** One call: the executable (`gh` unless a caller names another), the arguments placed before the call's, and the call's own. */
export interface GithubCall {
  readonly command: string
  readonly prefix?: ReadonlyArray<string> | undefined
  readonly args: ReadonlyArray<string>
}

/**
 * One stream's text, decoded with a decoder of its own: a character split over two chunks waits in that decoder and
 * never reaches the other stream or another call. The bytes past the bound are not decoded; the decoder is flushed last.
 */
const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    stream,
    () => ({ text: '', bytes: 0, decoder: new TextDecoder() }),
    (state, chunk) =>
      state.bytes > maxOutputBytes
        ? state
        : { text: state.text + state.decoder.decode(chunk, { stream: true }), bytes: state.bytes + chunk.length, decoder: state.decoder },
  ).pipe(Effect.map(state => state.text + state.decoder.decode()))

export const makeGithubGh = Effect.fn('github gh runner')(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return (call: GithubCall): Effect.Effect<string, GithubCliFailed> => {
    const verb = call.args.slice(0, 2).join(' ')
    const fail = (reason: GithubCliFailed['reason'], message: string, extra: { readonly exitCode?: number; readonly detail?: string } = {}) =>
      new GithubCliFailed({
        reason,
        command: call.command,
        verb,
        detail: extra.detail ?? '',
        message,
        hint: hints[reason],
        ...(extra.exitCode === undefined ? {} : { exitCode: extra.exitCode }),
      })

    return Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(call.command, [...(call.prefix ?? []), ...call.args], { stdin: 'ignore', extendEnv: true, forceKillAfter: '1 second' }),
        )
        const [exitCode, stdout, stderr] = yield* Effect.all([handle.exitCode, collect(handle.stdout), collect(handle.stderr)], { concurrency: 'unbounded' })

        return { exitCode: Number(exitCode), stdout, stderr }
      }),
    ).pipe(
      Effect.mapError(error => fail('CouldNotStart', `${call.command} could not start: ${error.message}`, { detail: error.message })),
      Effect.timeoutOption(timeout),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail('DidNotFinish', `gh ${verb} did not finish within 60 s`)),
          onSome: result => {
            if (result.exitCode === 0) return Effect.succeed(result.stdout)
            const detail = withoutCredentials(result.stderr.trim()).slice(0, stderrLimit)
            return Effect.fail(fail('Exited', `gh ${verb} exited ${result.exitCode}: ${detail}`, { exitCode: result.exitCode, detail }))
          },
        }),
      ),
      Effect.withSpan('github gh', { attributes: { verb } }),
    )
  }
})
