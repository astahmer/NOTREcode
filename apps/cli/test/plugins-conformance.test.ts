import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/** A plugin that breaks one conformance rule: a mutation whose description never says it runs only when asked. */
const files = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'spoke',
    name: 'Spoke',
    description: 'Wipes every spoke row.',
    version: '1.0.0',
    entry: 'src/spoke.ts',
    capabilities: { operations: ['spoke.wipe'] },
  }),
  'src/spoke.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const wipe = defineOperation({
  id: 'spoke.wipe',
  kind: 'mutation',
  description: 'Wipes every spoke row.',
  input: Schema.Struct({}),
  output: Schema.Struct({ wiped: Schema.Int }),
})

export default definePlugin({
  id: 'spoke',
  version: '1.0.0',
  operations: [wipe],
  setup: Effect.succeed([
    contribute(wipe).impl({ name: 'spoke', run: () => Effect.succeed({ wiped: 0 }) }),
    exposeTools({ name: 'spoke', entries: [{ _tag: 'Tool', operation: 'spoke.wipe' }] }),
  ]),
})
`,
} as const

/** A plugin source directory inside this package, so its imports resolve the way an installed one's do. */
const writeSource = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }
  })

const notreIn = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

describe('notre plugins conformance', () => {
  live(
    'runs the conformance suite on a built-in from the generated command, as text and as JSON',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => notreIn(dirs, args)

        const memory = yield* notre('plugins', 'conformance', 'memory')
        assert.isTrue(memory.success, memory.output)
        assert.include(memory.stdout, 'memory (builtin): conforms')
        assert.include(memory.stdout, 'ok   destructive-confirm')
        assert.include(memory.stdout, 'ok   hot-reload')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'plugins-conformance',
          command: 'notre plugins conformance memory',
          text: memory.output,
          replace: [[dirs.root, '<root>']],
        })

        const json = yield* notre('plugins', 'conformance', 'memory', '--json')
        assert.isTrue(json.success, json.output)
        assert.include(json.stdout, '"passed": true')

        const unknown = yield* notre('plugins', 'conformance', 'nope')
        assert.isFalse(unknown.success)
        assert.include(JSON.stringify(unknown), 'notre plugins list')
      }),
    // Three in-process boots of the CLI profile, each booting a scratch runtime for the run.
    60_000,
  )

  // A report whose own first line is `fails` exited 0, so a script or a CI step that ran it passed on a plugin that
  // broke a rule. The verdict `cli.verdict` exists for exactly this (`notre doctor` exits 1 on `worst: fail`).
  live(
    'a run that reports fails exits non-zero, on the text channel and on --json, and keeps the report on stdout',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'spoke-source')
        yield* writeSource(source)

        const installed = yield* notreIn(dirs, ['plugins', 'install', source, '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)

        const text = yield* notreIn(dirs, ['plugins', 'conformance', 'spoke'])
        assert.include(text.stdout, 'spoke (installed): fails', text.output)
        assert.isFalse(text.success, text.output)
        assert.strictEqual(text.exitCode, 1)
        assert.include(JSON.stringify(text), 'reported passed false')
        assert.include(text.stdout, 'FAIL writes-say-when', 'the report is still on stdout, not replaced by the failure')

        const json = yield* notreIn(dirs, ['plugins', 'conformance', 'spoke', '--json'])
        assert.isFalse(json.success, json.output)
        assert.include(json.stdout, '"passed": false')
      }),
    // Two boots of the CLI profile, one of them installing the plugin.
    120_000,
  )
})
