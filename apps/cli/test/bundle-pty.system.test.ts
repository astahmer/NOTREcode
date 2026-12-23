import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { bundleCopy, cliBundle } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const root = new URL('../../../', import.meta.url)

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

const ProcessRow = Schema.fromJsonString(Schema.Struct({ name: Schema.String, status: Schema.String, terminal: Schema.optional(Schema.Boolean) }))
const Failure = Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(false), error: Schema.Struct({ message: Schema.String, hint: Schema.String }) }))

/** A `notre` runner over a copy of the run's bundle under `parent`, on a scratch home beside it. */
const bundleUnder = (parent: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { dist, home } = yield* bundleCopy({ bundle: yield* cliBundle, parent })
    // `pnpm exec` puts `node_modules/.pnpm/node_modules` on NODE_PATH, where every hoisted platform package resolves;
    // an installed `notre` runs without it, so the child must too or the test passes where the owner's terminal fails.
    const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NODE_PATH: '' }

    return (args: ReadonlyArray<string>) => run('node', [path.join(dist, 'notre.mjs'), ...args], { cwd: home, env })
  })

/** A command that boots the plugins in its own process, which is what a missing native addon at boot breaks. */
const ownProcess = ['ops', 'run', 'installation.version', '--input', '{}']

const openTerminal = ['processes', 'start', 'shell', 'sleep 30', '--terminal.cols', '80', '--terminal.rows', '24', '--json']

describe('the Node bundle built inside apps/cli, as notre-update installs it', () => {
  it.live(
    'opens a terminal: the native pty binding resolves from the bundle, not only from the sources',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          // Inside apps/cli like `apps/cli/dist`, so the bundle resolves its runtime packages from the same node_modules.
          const node = yield* bundleUnder(path.join(project, 'apps/cli/.tmp'))

          yield* Effect.ensuring(
            Effect.gen(function* () {
              const version = yield* node(ownProcess)
              assert.strictEqual(version.exitCode, 0, version.stderr)
              const started = yield* node(openTerminal)
              assert.strictEqual(started.exitCode, 0, started.stderr)
              const row = yield* Schema.decodeUnknownEffect(ProcessRow)(started.stdout)
              assert.deepStrictEqual([row.status, row.terminal], ['running', true])
            }),
            node(['processes', 'shutdown', '--yes', '--json']).pipe(Effect.orDie),
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One rolldown build, shared by the run, plus three Node processes; the start waits for the supervisor to spawn the pty.
    60_000,
  )

  it.live(
    'a bundle with no binding beside it says so in one line and names the reinstall, not npm advice',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          // Outside the checkout, nothing on the resolution path holds @lydell/node-pty.
          const node = yield* bundleUnder(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bundle-pty-' }))
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const version = yield* node(ownProcess)
              assert.strictEqual(version.exitCode, 0, version.stderr)
              const started = yield* node(openTerminal)
              assert.notStrictEqual(started.exitCode, 0)
              const failure = yield* Schema.decodeUnknownEffect(Failure)(started.stderr.trim())
              assert.match(failure.error.message, /^no terminal binding for this machine: [^\n—]*@lydell\/node-pty[^\n—]*$/u)
              assert.include(failure.error.hint, 'pnpm install')
            }),
            node(['processes', 'shutdown', '--yes', '--json']).pipe(Effect.orDie),
          )
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
