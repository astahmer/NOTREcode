import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { type CliResult, runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Addresses, scratch paths and durations change every run; a recording names them, so two runs diff cleanly. */
const placeholders = (text: string, dirs: Scratch, url: string): ReadonlyArray<readonly [string, string]> => [
  [dirs.project, '<project>'],
  [url, '<url>'],
  ...[...new Set([...text.matchAll(/\bin \d+ ms/gu)].map(match => match[0]))].map((each): readonly [string, string] => [each, 'in <ms> ms']),
]

/** What one run printed: its two streams, then the rendered failure, if any. */
const body = (result: CliResult) => {
  const printed = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(part => part !== '')
  const failure = result.failure === undefined ? [] : [`error: ${result.failure.message}`, `hint: ${result.failure.hint}`]
  return [...printed, ...failure].join('\n')
}

/** One `$ command` block of a recording: what was typed, then what it printed. */
const block = (command: string, result: CliResult) => `$ ${command}\n${body(result)}`

/**
 * `notre fleet run` on a scratch installation whose `notre serve` hosts the coordinator: no worker ever joins, so the command
 * is placed here with the reason the coordinator gives, and a worker that is not connected fails with the command that
 * lists the ones that are. Recorded under `apps/cli/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */
describe('notre fleet run', () => {
  live(
    'runs the command where the coordinator places it, and refuses what it cannot run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeFile(
          `${dirs.home}/config.json`,
          JSON.stringify({
            // The coordinator rides on the running server: `fleet.run` answers only where it is hosted.
            plugins: { builtin: { fleet: { enabled: true } } },
            server: { tokens: [{ token: 'secret:T', participant: { id: 'me', kind: 'human' } }] },
          }),
        )
        const env = { NOTRECODE_SECRET_T: 'token' }
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        yield* Effect.addFinalizer(() => server.stop)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        // `--port 0` picks a port, so the command names the server it is not configured with (`server.host:server.port`).
        const ran = yield* notre(['fleet', 'run', 'echo', 'fleet-hi', '--workspace', dirs.project, '--remote-url', url])
        assert.isTrue(ran.success, `${ran.failure?.message ?? ''}\n${ran.failure?.hint ?? ''}\n${ran.output}`)
        // The command's own stdout is the result; where it ran and how it ended are the status line beside it.
        assert.include(ran.stdout, 'fleet-hi')
        assert.include(ran.stderr, 'local (no-eligible-workers)')
        assert.match(ran.stderr, /exit 0 on local in \d+ ms/u)

        // A worker that is not connected is a failure, not a silent fall back to this machine, and the hint names the
        // command that shows the workers that are.
        const unknown = yield* notre(['fleet', 'run', '--worker', 'nope', 'true', '--remote-url', url])
        assert.isFalse(unknown.success, unknown.output)
        assert.include(unknown.failure?.hint ?? '', 'fleet.workers')

        const empty = yield* notre(['fleet', 'run', '--remote-url', url])
        assert.isFalse(empty.success, empty.output)
        assert.strictEqual(empty.failure?.message, 'notre fleet run needs a command')
        assert.include(empty.failure?.hint ?? '', 'notre fleet run -- <command>')

        // The first block's `$` line is the command `recordOutput` writes its header from.
        const text = [
          body(ran),
          block('notre fleet run --worker nope true --remote-url <url>', unknown),
          block('notre fleet run --remote-url <url>', empty),
        ].join('\n\n')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'fleet-run',
          command: 'notre fleet run -- echo fleet-hi --workspace <project> --remote-url <url>',
          text,
          replace: placeholders(text, dirs, url),
        })
      }),
    // One serve boot (the whole CLI profile, SQLite, every capability) and four commands over it.
    120_000,
  )
})
