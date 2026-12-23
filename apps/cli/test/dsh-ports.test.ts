import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The DSH plugins ported natively (plans/22-dsh-ports.md) on the CLI channel: each built-in enabled, its generated
 * commands run, and the output recorded under apps/cli/artifacts/ with `NOTRECODE_SCREENSHOTS=1`.
 */
describe('notre policies, references: native DSH ports', () => {
  it.live(
    'enable each port, then save, list, check and attach through the generated commands',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const docs = path.join(dirs.root, 'docs')
        yield* fs.makeDirectory(docs)
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.map(arg => (arg.includes(' ') || arg.startsWith('[') ? `'${arg}'` : arg)).join(' ')}`.replaceAll(dirs.root, '<tmp>'),
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [[dirs.root, '<tmp>']],
          })
        const step = (name: string, ...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${result.output}${result.failure?.message ?? ''}`)
            yield* record(name, args, result)

            return result
          })

        yield* step('dsh-ports-enable', 'plugins', 'enable', 'policies')
        yield* notre('plugins', 'enable', 'references')

        yield* step(
          'policies-save',
          'policies',
          'save',
          'no force push',
          '--tool',
          'shell.run',
          '--match',
          'push.*--force',
          '--reason',
          'rewrites shared history',
        )
        const listed = yield* step('policies-list', 'policies', 'list')
        assert.include(listed.output, 'no force push')
        const checked = yield* step('policies-check', 'policies', 'check', 'shell_run', '--arguments', '{"command":"git push --force"}')
        assert.include(checked.output, 'denied by no force push')

        yield* step('references-save', 'references', 'save', 'docs', docs)
        const attached = yield* step('references-attach', 'references', 'attach', 'docs', '--thread', 't1')
        assert.include(attached.output, 'attached to t1: docs')
        yield* step('references-list', 'references', 'list', '--thread', 't1')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eight commands, each booting the CLI runtime in-process with the ports' SQLite migrations.
    60_000,
  )
})
