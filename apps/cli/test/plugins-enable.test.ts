import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre plugins disable <id>` then `notre plugins enable <id>` failed on a trusted plugin: "the entry of trophy could not
 * be imported: @notrecode/kernel is not provided by this notrecode process". Enabling reads the plugin's config Schema before
 * it writes anything, and that import goes through the `node_modules` shims written beside the plugin, which resolve
 * through this process's module registry. A plugin that booted disabled was never loaded, so nothing had registered it.
 * `plugins info` failed the same way, which is the command a person runs to find out what is wrong.
 */

const files = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'trophy',
    name: 'Trophy',
    description: 'Counts achievements.',
    version: '1.0.0',
    entry: 'src/trophy.ts',
    config: 'configSchema',
    capabilities: { operations: ['trophy.count'] },
  }),
  'src/trophy.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

export const configSchema = Schema.Struct({ label: Schema.optionalKey(Schema.String) })

const count = defineOperation({
  id: 'trophy.count',
  kind: 'query',
  description: 'How many achievements were counted.',
  input: Schema.Struct({}),
  output: Schema.Struct({ count: Schema.Int }),
})

export default definePlugin({
  id: 'trophy',
  version: '1.0.0',
  operations: [count],
  setup: Effect.succeed([
    contribute(count).impl({ name: 'trophy', run: () => Effect.succeed({ count: 0 }) }),
    exposeTools({ name: 'trophy', entries: [{ _tag: 'Tool', operation: 'trophy.count' }] }),
  ]),
})
`,
} as const

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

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

describe('an installed plugin that booted disabled', () => {
  live(
    'enables afterwards, and `plugins info` answers instead of failing on its own entry',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'trophy-source')
        yield* writeSource(source)

        const installed = yield* notre(dirs, ['plugins', 'install', source, '--disabled', '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)

        // Nothing loaded it yet: this process has never prepared its directory, which is the state `enable` starts from.
        const info = yield* notre(dirs, ['plugins', 'info', 'trophy'])
        assert.isTrue(info.success, info.output)
        assert.include(info.stdout, 'trophy')

        const enabled = yield* notre(dirs, ['plugins', 'enable', 'trophy'])
        assert.isTrue(enabled.success, enabled.output)
        assert.include(enabled.stdout, 'enabled trophy')

        const counted = yield* notre(dirs, ['trophy', 'count'])
        assert.isTrue(counted.success, counted.output)
      }),
    120_000,
  )
})
