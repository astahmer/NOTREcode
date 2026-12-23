import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { builtCli } from '@notrecode/cli-testing/served'
import { Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const transcript = new URL('../artifacts/cli-session.txt', import.meta.url)

/** One `--json` answer read back for its ids, which the recorded transcript replaces with placeholders. */
const Ids = Schema.Struct({
  space: Schema.Struct({ id: Schema.String }),
  pages: Schema.Array(Schema.Struct({ id: Schema.String, draftId: Schema.String })),
})

/**
 * The session, in the order a person works: a space, one page, its body, a line appended, a read, the history, a search,
 * then a pin into a fresh thread and that thread's pins. Every spelling is the generated one (`notre help spaces`,
 * `notre help spaces page`), so this is also the proof that the operations reach the CLI.
 */
const session = (thread: string) =>
  [
    ['spaces', 'create', '--title', 'Ops', '--scope', '{"kind":"team"}'],
    ['spaces', 'page', 'create', '--space', 'ops', '--title', 'Runbook'],
    ['spaces', 'page', 'write', '--page', 'ops/runbook', '--base-version', '0', '--text', 'rollback with the blue switch\n'],
    ['spaces', 'page', 'append', '--page', 'ops/runbook', '--text', 'escalate to the on-call if the switch sticks\n'],
    ['spaces', 'page', 'read', '--page', 'ops/runbook'],
    ['spaces', 'page', 'history', '--page', 'ops/runbook', '--limit', '5'],
    ['spaces', 'search', '--query', 'rollback'],
    ['spaces', 'pin', '--thread', thread, '--page', 'ops/runbook', '--mode', 'inline'],
    ['spaces', 'pins', '--thread', thread],
  ] satisfies ReadonlyArray<ReadonlyArray<string>>

/** ISO instants and epoch milliseconds: the two spellings a clock reaches this transcript in. */
const isoInstant = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g
const epochMillis = /\b1[6-9]\d{11}\b/g

describe('spaces: a CLI session', () => {
  it.live(
    'records one command per line with its output, and every id and timestamp replaced',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = yield* builtCli
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-spaces-cli-' })
        // The one setting the session needs: spaces on. Nothing else is enabled, and nothing is shared but this home.
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { spaces: { enabled: true } } } }))
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_OPEN: '0' }
        // A fresh process per call: the claim is that the session survives across them, in the home alone.
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const child = yield* spawner.spawn(ChildProcess.make(process.execPath, [entry, ...args], { env, extendEnv: true, killSignal: 'SIGKILL' }))
            const [stdout, stderr, code] = yield* Effect.all(
              [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
              { concurrency: 'unbounded' },
            )
            if (Number(code) !== 0) return yield* Effect.fail(new Error(`notre ${args.join(' ')} exited ${Number(code)}: ${stderr}`))

            return stdout
          })

        const thread = (yield* notre(['threads', 'new', 'Rollback run'])).trim()
        const outputs: Array<{ readonly args: ReadonlyArray<string>; readonly stdout: string }> = []
        for (const args of session(thread)) outputs.push({ args, stdout: yield* notre(args) })

        // The ids only a JSON answer names: the human output of a write or an append has no renderer, so its row carries
        // them, and a recorded session may not carry an id that changes per run.
        const get = ['spaces', 'get', '--space', 'ops', '--json']
        const got = yield* notre(get)
        const ids = Schema.decodeUnknownSync(Ids)(JSON.parse(got))
        const [page] = ids.pages
        if (page === undefined) return yield* Effect.die(new Error('the space holds the page the session created'))

        const recorded = [
          ...outputs.flatMap(step => [`$ notre ${step.args.join(' ')}`, step.stdout.trimEnd(), '']),
          `$ notre ${get.join(' ')}`,
          got.trimEnd(),
          '',
        ]
          .join('\n')
          .replaceAll(ids.space.id, '<space>')
          .replaceAll(page.id, '<page>')
          .replaceAll(page.draftId, '<draft>')
          .replaceAll(thread, '<thread>')
          .replace(isoInstant, '<time>')
          .replace(epochMillis, '<time>')

        const file = yield* path.fromFileUrl(transcript)
        if (yield* Effect.sync(() => process.env['NOTRECODE_SCREENSHOTS'] === '1')) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(file, recorded)
          return
        }
        const expected = yield* fs.readFileString(file)
        assert.strictEqual(
          recorded,
          expected,
          'the CLI session matches plugins/spaces/artifacts/cli-session.txt; re-record it with NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run --project system plugins/spaces/test/cli-session.system.test.ts',
        )
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer))),
    // Ten CLI processes on one SQLite home, each booting the plugin set, after the bundle build when this file runs first.
    120_000,
  )
})
