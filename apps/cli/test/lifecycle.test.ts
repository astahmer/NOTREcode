import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('installation lifecycle commands', () => {
  live(
    'notre backup create, preview and restore into a fresh home, where notre threads list shows the backed-up thread',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        const archive = path.join(dirs.root, 'backup.tar.gz')
        const fresh = path.join(dirs.root, 'fresh')
        const run = (home: string, args: ReadonlyArray<string>) => runCliIn({ home, project: dirs.project, args })
        assert.isTrue((yield* run(dirs.home, ['threads', 'new', 'kept by the backup'])).success)

        const created = yield* run(dirs.home, ['backup', 'create', '--out', archive])
        assert.isTrue(created.success, created.output)
        assert.match(created.stdout, /^✓ backed up to .*backup\.tar\.gz\n {2}size {6}\d+ bytes$/mu)
        assert.match(created.stdout, /^ {2}sha256 {4}[0-9a-f]{64}$/mu)
        assert.include(created.stdout, 'left out  ai-accounts')

        const preview = yield* run(dirs.home, ['backup', 'preview', archive, '--home', fresh])
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, '(fresh home) · checksums verified')
        assert.isFalse(yield* fs.exists(fresh))

        const unconfirmed = yield* run(dirs.home, ['backup', 'restore', archive, '--home', fresh])
        assert.isFalse(unconfirmed.success)
        assert.include(unconfirmed.failure?.hint ?? '', '--yes')

        const restored = yield* run(dirs.home, ['backup', 'restore', archive, '--home', fresh, '--yes'])
        assert.isTrue(restored.success, restored.output)
        const listed = yield* run(fresh, ['threads', 'list'])
        assert.include(listed.stdout, 'kept by the backup')

        const replace: ReadonlyArray<readonly [string, string]> = [
          [dirs.root, '<tmp>'],
          [path.join(dirs.root, '..'), '<tmpdir>'],
        ]
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'backup',
          command: 'notre backup create --out <tmp>/backup.tar.gz … (one session: create, preview, refused restore, restore, list in the restored home)',
          text: [
            created.output,
            `$ notre backup preview <tmp>/backup.tar.gz --home <tmp>/fresh\n${preview.output}`,
            `$ notre backup restore <tmp>/backup.tar.gz --home <tmp>/fresh\n${unconfirmed.output}error: ${unconfirmed.failure?.message}\nhint: ${unconfirmed.failure?.hint}\n[exit ${unconfirmed.exitCode}]`,
            `$ notre backup restore <tmp>/backup.tar.gz --home <tmp>/fresh --yes\n${restored.output}`,
            `$ NOTRECODE_HOME=<tmp>/fresh notre threads list\n${listed.output}`,
          ]
            .join('\n')
            .replaceAll(/sha256 [0-9a-f]{64}/gu, 'sha256 <sha256>')
            .replaceAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, '<thread>')
            .replaceAll(/\d+ bytes/gu, '<n> bytes'),
          replace,
        })
      }),
    // Seven in-process CLI runs, each booting a runtime on a real SQLite file.
    20_000,
  )
})
