import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn, type CliResult } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { Effect, FileSystem, Path } from 'effect'

// Boots the runtime per command and each DSH plugin starts its own confined Node child with real Cordis: seconds per step.
const boots = 120_000

/** The real dshfiles checkout, read-only. Without it the test is skipped. */
const dshfiles = `${globalThis.process.env.HOME ?? ''}/dev/dshfiles/plugins/@dshfiles`
const hasDshfiles = await Effect.runPromise(
  FileSystem.FileSystem.use(fs => fs.exists(`${dshfiles}/policies/dist/index.js`)).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(NodeServices.layer),
  ),
)

describe.skipIf(!hasDshfiles)('notre dsh: DSH plugins loaded unmodified', () => {
  it.live(
    'enable dsh-compat, inspect, import (plugins.install, isolated), run the imported tools, sync, and report an unsupported shape',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-dsh-cli-' }))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
            name,
            command: `notre ${args.join(' ').replaceAll(dshfiles, '<dshfiles>')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [
              [root, '<tmp>'],
              [dshfiles, '<dshfiles>'],
              [path.resolve(import.meta.dirname, '..', '..', '..'), '<repo>'],
              [globalThis.process.execPath, '<node>'],
            ],
          })
        const step = (name: string, ...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${result.output}${result.failure?.message ?? ''}`)
            yield* record(name, args, result)

            return result
          })

        yield* step('dsh-enable', 'plugins', 'enable', 'dsh-compat')
        const inspected = yield* step('dsh-inspect', 'dsh', 'inspect', `${dshfiles}/policies`)
        assert.include(inspected.output, 'mapped   tool: policy_check → dsh-policies.policyCheck')
        assert.include(inspected.output, 'skipped  tool: cordis_inspect_list')

        const imported = yield* step('dsh-import', 'dsh', 'import', `${dshfiles}/policies`)
        assert.include(imported.output, 'installed dsh-policies')

        const generated = yield* step('dsh-generated-command', '--json', 'dsh-policies', 'policy-check', '--tool', 'bash')
        assert.include(generated.output, '"denied": false')

        const synced = yield* step('dsh-sync', 'dsh', 'sync', '--dry-run')
        assert.include(synced.output, 'dsh-policies')

        const unsupported = yield* step('dsh-inspect-unsupported', 'dsh', 'inspect', `${dshfiles}/apply-patch`)
        assert.include(unsupported.output, 'skipped  service: fs')
        assert.include(unsupported.output, 'notre plugins create')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
