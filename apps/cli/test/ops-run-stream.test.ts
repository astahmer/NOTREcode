import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** What `notre ops list --json` prints: the registry, one row per operation. */
const Listed = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })))

/**
 * A streaming operation answers many elements, so `notre ops run` cannot print it as one value. The kernel says so as an
 * `UnknownOperation` (`<id> is a subscription; use streamEncoded`), and the CLI used to read that as a typo and suggest
 * the very id it was given; the recovery path is the command that does follow the stream (`notre ops watch`).
 */
describe('ops run on a streaming operation names the command that follows it', () => {
  live(
    'points a subscription at `notre ops watch`, and never suggests the id it was given',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'list', '--kind', 'subscription', '--json'] })
        assert.strictEqual(listed.exitCode, 0, listed.stderr)
        const subscriptions = Schema.decodeUnknownSync(Listed)(listed.stdout)
        assert.isAbove(subscriptions.length, 0, 'a default installation provides a subscription')
        const [first] = subscriptions
        const id = first?.id ?? ''
        const ran = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', id, '{}'] })
        assert.strictEqual(ran.exitCode, 2, `notre ops run ${id}: ${ran.stderr}`)
        assert.strictEqual(ran.stdout, '', 'a streaming operation prints no value')
        assert.include(ran.stderr, `notre ops watch ${id}`, 'the recovery path is the command that follows the stream')
        assert.notInclude(ran.stderr, `Did you mean ${id}`, 'the id it was given is no typo to suggest')
      }),
    // Two in-process CLI boots (~0.7 s idle, up to 20 s each when the machine is loaded).
    60_000,
  )
})
