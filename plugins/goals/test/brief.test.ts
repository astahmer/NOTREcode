import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { goalsCreate } from '../src/index.ts'
import { session } from './harness.ts'

const tempHome = Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-brief-' }))

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** `goals.brief`, read by operation id as agent-runtimes reads it: the id is the whole contract between the two plugins. */
const Brief = Schema.Struct({ text: Schema.NullOr(Schema.String) })
const decodeBrief = Schema.decodeUnknownSync(Brief)
const briefOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invokeEncoded('goals.brief', { threadId }), decodeBrief))

describe('goals.brief', () => {
  it.live(
    'a thread with an open goal opens its turns with it, and says stalled once no round ran for the threshold',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'release' })
              const other = yield* kernel.invoke(threadsCreate, { title: 'nothing open' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the parser fix', maxRounds: 30, start: false })

              const fresh = yield* briefOf(thread.id)
              assert.isNotNull(fresh.text)
              assert.include(fresh.text ?? '', 'Your goal, round 0/30, last round 0m ago: Ship the parser fix')
              assert.notInclude(fresh.text ?? '', 'stalled', 'a goal created just now has not stalled')
              assert.isNull((yield* briefOf(other.id)).text, 'a thread with no open goal gets no block')

              // Three hours on with no round since the goal was created: the store's own timestamps say it stalled.
              const sql = yield* SqlClient.SqlClient
              yield* sql`UPDATE goal_events SET at = at - ${3 * 60 * 60_000} WHERE goal_id = ${goal.id} AND kind = 'created'`
              const stalled = yield* briefOf(thread.id)
              assert.include(stalled.text ?? '', 'Your goal, round 0/30, last round 3h ago, stalled: Ship the parser fix')
              assert.include(stalled.text ?? '', 'A stalled goal needs a step this turn, or goals_pause with the reason.')
            }),
          })
        }),
      ),
    30_000,
  )

  it.live(
    'a coordinator’s block names the open goal of each thread it delegated to, without describing those threads',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const sql = yield* SqlClient.SqlClient
              const [coordinator, child, stranger] = yield* Effect.forEach(['coordinator', 'child', 'stranger'], title =>
                kernel.invoke(threadsCreate, { title }),
              )
              if (coordinator === undefined || child === undefined || stranger === undefined) return assert.fail('three threads were created')
              yield* sql`INSERT INTO delegations ${sql.insert({
                child_thread: child.id,
                parent_thread: coordinator.id,
                run_id: 'no-such-run',
                agent: 'worker',
                title: 'child',
                task: 'a task',
                depth: 1,
                created_at: 1,
                reported_at: 1,
              })}`
              yield* kernel.invoke(goalsCreate, { threadId: child.id, objective: 'Port the parser', maxRounds: 30, start: false })
              yield* kernel.invoke(goalsCreate, { threadId: stranger.id, objective: 'Unrelated work', maxRounds: 30, start: false })

              const brief = yield* briefOf(coordinator.id)
              assert.include(brief.text ?? '', 'Port the parser')
              assert.notInclude(brief.text ?? '', 'Unrelated work', 'a thread it did not delegate to is not its concern')
            }),
          })
        }),
      ),
    30_000,
  )
})
