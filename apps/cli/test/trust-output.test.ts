import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * What `notre trust status` and `notre trust revoke` print: one line naming the state, the project and where the trust comes
 * from, then what a trusted project would load. A tab is a column that a terminal, a log and a screen reader each read
 * differently, so none is left.
 */
describe('trust output', () => {
  live(
    'trust status names the state, the project and the source in one line, with no tabs',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', 'status'] })
        assert.isTrue(status.success, status.output)
        // A project holding no `.notrecode/` is trusted because there is nothing to load, and says so in the reader's words.
        const first = status.stdout.split('\n')[0]
        assert.match(first ?? '', /^✓ trusted {2}\S.*\/project · nothing to load$/u, status.stdout)
        assert.notInclude(status.stdout, '\t')
        assert.match(status.stdout, /^fingerprint [0-9a-f]{64}$/mu, status.stdout)
        // The paths the project would load sit in one column, the plugins directory last.
        assert.include(status.stdout, `plugins ${dirs.project}/.notrecode/plugins (missing)`)
      }),
    // The file's first boot pays the plugin graph: 14 to 21 s on a busy host, 31 s with an empty Vitest module cache.
    60_000,
  )

  live(
    'a stored grant, an untrusted project and a revoke each read as the state they are',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // A `.notrecode/` to load: the project is no longer trusted for free, so trust becomes a decision.
        yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'config.json'), '{}')

        const untrusted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', 'status'] })
        assert.match(untrusted.stdout.split('\n')[0] ?? '', /^✗ untrusted {2}\S.*\/project · no grant recorded$/u, untrusted.stdout)
        // The one command that fixes it rides beside the report, on stderr so stdout stays the report.
        assert.include(untrusted.stderr, 'next: Run `notre trust`')
        assert.include(untrusted.stdout, 'config  ')
        assert.notInclude(untrusted.stdout, '\t')

        const granted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', '--yes'] })
        assert.isTrue(granted.success, granted.output)
        const stored = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', 'status'] })
        assert.match(stored.stdout.split('\n')[0] ?? '', /^✓ trusted {2}\S.*\/project · a stored grant$/u, stored.stdout)
        assert.notInclude(stored.stderr, 'next: ')

        const revoked = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', 'revoke', '--yes'] })
        assert.isTrue(revoked.success, revoked.output)
        assert.match(revoked.stdout.split('\n')[0] ?? '', /^✗ untrusted {2}\S.*\/project · no grant recorded$/u, revoked.stdout)
        assert.notInclude(revoked.stdout, '\t')
      }),
    // Three in-process boots of the core CLI profile.
    30_000,
  )

  live('a revoke under NOTRECODE_TRUST_ALL=1 stays trusted and says which setting keeps it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      yield* fs.makeDirectory(path.join(dirs.project, '.notrecode'), { recursive: true })
      yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'config.json'), '{}')
      const revoked = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', 'revoke', '--yes'], env: { NOTRECODE_TRUST_ALL: '1' } })
      assert.isTrue(revoked.success, revoked.output)
      assert.match(revoked.stdout.split('\n')[0] ?? '', /^✓ trusted {2}\S.*\/project · NOTRECODE_TRUST_ALL=1$/u, revoked.stdout)
      // A revoke that changed nothing says why, so the reader knows where the trust comes from.
      assert.include(revoked.stderr, 'still trusted through environment')
    }),
  )
})
