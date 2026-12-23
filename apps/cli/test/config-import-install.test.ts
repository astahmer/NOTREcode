import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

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
import { Effect, Schema } from 'effect'

export const configSchema = Schema.Struct({ label: Schema.optionalKey(Schema.String) })

const count = defineOperation({ id: 'trophy.count', kind: 'query', description: 'Count.', input: Schema.Struct({}), output: Schema.Struct({ count: Schema.Int }) })

export default definePlugin({
  id: 'trophy',
  version: '1.0.0',
  operations: [count],
  setup: Effect.succeed([contribute(count).impl({ name: 'trophy', run: () => Effect.succeed({ count: 0 }) })]),
})
`,
} as const

const InstalledConfig = Schema.Struct({
  plugins: Schema.Struct({ installed: Schema.Struct({ trophy: Schema.Struct({ config: Schema.Struct({ label: Schema.String }) }) }) }),
})

it.live(
  'config import --install previews the missing plugin with its source, installs it on apply and applies its config in the same run',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* scratch
      const target = yield* scratch
      const plugin = path.join(source.root, 'trophy')
      for (const [name, text] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(plugin, name)), { recursive: true })
        yield* fs.writeFileString(path.join(plugin, name), text)
      }
      const notre = (dirs: typeof source, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      const installed = yield* notre(source, ['plugins', 'install', plugin, '--yes'])
      assert.isTrue(installed.success, installed.output)
      assert.isTrue((yield* notre(source, ['plugins', 'configure', 'trophy', '{"label":"gold"}'])).success)
      const file = path.join(source.root, 'setup.json')
      assert.isTrue((yield* notre(source, ['config', 'export', '--out', file])).success)

      const preview = yield* notre(target, ['config', 'import', file, '--install'])
      assert.isTrue(preview.success, preview.output)
      assert.include(preview.stdout, `install trophy 1.0.0 from ${plugin}`)
      assert.notInclude((yield* notre(target, ['plugins', 'list'])).stdout, 'trophy', 'a preview installs nothing')

      const applied = yield* notre(target, ['config', 'import', file, '--install', '--apply', '--yes'])
      assert.isTrue(applied.success, applied.output)
      assert.match(applied.stdout, /installed trophy 1\.0\.0 \(sha256-[0-9a-f]+\)/)
      assert.include(applied.stdout, 'set    trophy.config')
      const written = Schema.decodeUnknownSync(Schema.fromJsonString(InstalledConfig))(yield* fs.readFileString(path.join(target.home, 'config.json')))
      assert.strictEqual(written.plugins.installed.trophy.config.label, 'gold')

      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'config-import-install',
        command: 'notre config import <tmp>/setup.json --install && notre config import <tmp>/setup.json --install --apply --yes',
        text: `${preview.output}${applied.output}`,
        replace: [[source.root, '<tmp>']],
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  120_000,
)
