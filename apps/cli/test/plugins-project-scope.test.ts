import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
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

describe('project plugin settings', () => {
  live(
    'explains trust and applies the setting after review',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'trophy-source')
        yield* writeSource(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
        yield* dirs.write('.notrecode/config.json', '{}')
        const trusted = yield* notre(dirs, ['trust', '--yes'])
        assert.isTrue(trusted.success, trusted.output)
        const disabled = yield* notre(dirs, ['plugins', 'disable', 'trophy', '--project'])
        assert.isTrue(disabled.success, disabled.output)
        assert.include(
          disabled.stdout,
          'If the next command still shows the old value, run notre trust status, then notre trust in this project to review and load the changed config.',
        )
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'plugins-project-scope',
          command: 'notre plugins disable trophy --project',
          text: disabled.output,
          replace: [[dirs.root, '<root>']],
        })
        const status = yield* notre(dirs, ['trust', 'status', '--json'])
        assert.isTrue(status.success, status.output)
        assert.strictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ status: Schema.String })))(status.stdout).status, 'changed')
        const reviewed = yield* notre(dirs, ['trust', '--yes'])
        assert.isTrue(reviewed.success, reviewed.output)
        const list = yield* notre(dirs, ['plugins', 'list', 'trophy', '--json'])
        assert.isTrue(list.success, list.output)
        const rows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }))))(list.stdout)
        assert.strictEqual(rows.find(row => row.id === 'trophy')?.status, 'disabled')
        assert.isFalse((yield* notre(dirs, ['trophy', 'count'])).success)
        const other = path.join(dirs.root, 'other')
        yield* fs.makeDirectory(other, { recursive: true })
        assert.isTrue((yield* runCliIn({ home: dirs.home, project: other, args: ['trophy', 'count'] })).success)
        const configured = yield* runCliIn({ home: dirs.home, project: other, args: ['plugins', 'configure', 'trophy', '{"label":"test"}', '--project'] })
        assert.isTrue(configured.success, configured.output)
        assert.include(configured.stdout, 'run notre trust status, then notre trust in this project')
      }),
    120_000,
  )
})
