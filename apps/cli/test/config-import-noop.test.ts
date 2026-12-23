import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

it.live(
  'confirmed import without applicable changes gives install advice without a retry hint',
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const config = path.join(dirs.home, 'config.json')
      const before = '{"server":{"port":7340}}\n'
      yield* fs.writeFileString(config, before)
      const document = path.join(dirs.root, 'import.json')
      yield* fs.writeFileString(
        document,
        JSON.stringify({
          format: 'notrecode.config',
          version: 1,
          exportedAt: '2026-12-01',
          selection: { plugins: null, keys: null },
          settings: [],
          plugins: { builtin: [], directories: [], installed: [{ id: 'acme', kind: 'installed', source: 'npm:@acme/plugin' }] },
          secrets: [],
        }),
      )
      const args = ['config', 'import', document, '--apply', '--yes']
      const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args })
      assert.isTrue(result.success, result.output)
      assert.strictEqual(yield* fs.readFileString(config), before)
      assert.include(result.output, 'notre plugins install npm:@acme/plugin')
      assert.include(result.output, 'Nothing was written: no applicable changes.')
      assert.notInclude(result.output, 'Re-run with --apply')
      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'config-import-noop',
        command: 'notre config import <tmp>/import.json --apply --yes',
        text: result.output,
        replace: [[dirs.root, '<tmp>']],
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  30000,
)
