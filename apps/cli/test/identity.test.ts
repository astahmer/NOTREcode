import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

interface IdentityJson {
  readonly participant: { readonly id: string; readonly kind: string }
  readonly federation: { readonly enabled: boolean; readonly did: string | null; readonly url: string | null }
  readonly project: string | null
  readonly trust: { readonly status: string } | null
}

describe.concurrent('identity', () => {
  live('refuses with the way to turn federation on, then shows the configured participant and trust', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      // Federation is off by default and owns `notre identity`: the refusal names the command that turns it on, never a
      // config file to edit (golden rule 11).
      const off = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['identity'] })
      assert.isFalse(off.success, off.output)
      assert.include(off.failure?.hint ?? '', 'notre plugins enable federation', off.output)

      yield* fs.writeFileString(
        path.join(dirs.home, 'config.json'),
        JSON.stringify({ plugins: { builtin: { federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:4999' } } } } }),
      )
      const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['identity', '--json'] })
      assert.isTrue(result.success, result.output)
      const identity = parse<IdentityJson>(result.stdout)
      assert.deepStrictEqual(identity.participant, { id: 'local', kind: 'human' })
      assert.isTrue(identity.federation.enabled)
      assert.isString(identity.trust?.status)

      const human = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['identity'] })
      assert.include(human.stdout, 'participant local (human)')
      assert.include(human.stdout, `federation  ${identity.federation.did} · http://127.0.0.1:4999`)
      assert.include(human.stdout, 'trust       ')
      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'identity',
        command: 'notre identity',
        text: human.output,
        replace: [
          [dirs.project, '<project>'],
          [identity.federation.did ?? '', '<did>'],
        ],
      })
    }),
  )

  live(
    'with federation enabled it prints the installation did:key and the published URL, the same on every call',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            participant: { id: 'ada', kind: 'human' },
            plugins: { builtin: { federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:4999' } } } },
          }),
        )
        const first = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['identity', '--json'] })
        assert.isTrue(first.success, first.output)
        const identity = parse<IdentityJson>(first.stdout)
        assert.deepStrictEqual(identity.participant, { id: 'ada', kind: 'human' })
        assert.isTrue(identity.federation.enabled)
        assert.match(identity.federation.did ?? '', /^did:key:z/u)
        assert.strictEqual(identity.federation.url, 'http://127.0.0.1:4999')
        const again = parse<IdentityJson>((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['identity', '--json'] })).stdout)
        assert.strictEqual(again.federation.did, identity.federation.did)
      }),
    10_000,
  )
})
