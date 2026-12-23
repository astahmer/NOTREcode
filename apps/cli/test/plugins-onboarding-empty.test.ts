import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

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

describe('empty plugin onboarding', () => {
  live(
    'reports no steps in human output and keeps the JSON report',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'trophy-source')
        yield* writeSource(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)
        const result = yield* notre(dirs, ['plugins', 'onboarding', 'trophy'])
        assert.isTrue(result.success, result.output)
        assert.include(result.stdout, 'No onboarding steps for trophy.')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'plugins-onboarding-empty',
          command: 'notre plugins onboarding trophy',
          text: result.output,
          replace: [[dirs.root, '<root>']],
        })
        const json = yield* notre(dirs, ['plugins', 'onboarding', 'trophy', '--json'])
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(JSON.parse(json.stdout).steps, [])
      }),
    120_000,
  )
})
