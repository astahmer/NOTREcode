import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Ref, Schema } from 'effect'

/** A fresh SQLite file per test; scoped to the test that created it. */
export const database = temporaryDatabase('guards.db')

type Json = typeof Schema.Json.Type

const Page = Schema.Struct({ items: Schema.Array(Schema.Json), next: Schema.NullOr(Schema.String) })
type Page = typeof Page.Type

/** The world a guard reads: a page of pull requests, a read that fails, and a mutation a guard must never call. */
export const fixturePrs = defineOperation({ id: 'fixture.prs', kind: 'query', description: 'Pull requests.', input: Schema.Struct({}), output: Page })
export const fixtureBroken = defineOperation({
  id: 'fixture.broken',
  kind: 'query',
  description: 'Always fails.',
  input: Schema.Struct({}),
  output: Schema.Json,
  error: Schema.String,
})
export const fixtureMerge = defineOperation({ id: 'fixture.merge', kind: 'mutation', description: 'Merges.', input: Schema.Struct({}), output: Schema.Json })

export const fixture = (page: Ref.Ref<Page>, calls: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture',
    version: '0.1.0',
    operations: [fixturePrs, fixtureBroken, fixtureMerge],
    setup: Effect.succeed([
      contribute(fixturePrs).impl({
        name: 'ref',
        strength: 'default',
        run: () =>
          Effect.andThen(
            Ref.update(calls, count => count + 1),
            Ref.get(page),
          ),
      }),
      contribute(fixtureBroken).impl({ name: 'ref', strength: 'default', run: () => Effect.fail('upstream is down') }),
      contribute(fixtureMerge).impl({ name: 'ref', strength: 'default', run: () => Effect.succeed<Json>(null) }),
    ]),
  })
