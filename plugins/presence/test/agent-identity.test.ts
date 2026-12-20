import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makePresencePlugin, presenceList } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { Here } from '../src/here.ts'

/**
 * Agents everywhere (M35, VISION §6 item 32): presence draws an agent with the identity the participants plugin answers
 * for it (M33's `Profile.agent`), the same glyph, tone and name its thread rows and mention chips read, so one agent
 * looks identical on every surface; and a subagent run (`parentRunId`) wears its parent's face, saying "via" whom.
 */

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'corr-alice' }

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const runsList = defineOperation({
  id: 'runs.list',
  kind: 'query',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    states: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      kind: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      state: Schema.String,
      createdAt: Schema.Number,
      updatedAt: Schema.Number,
    }),
  ),
})
const runsGet = defineOperation({
  id: 'runs.get',
  kind: 'query',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Json,
})
class AgentNotFound extends Schema.TaggedError<AgentNotFound>()('AgentNotFound', { id: Schema.String }) {}
const agentsGet = defineOperation({
  id: 'agents.get',
  kind: 'query',
  input: Schema.Struct({ id: Schema.String }),
  output: Schema.Json,
  error: AgentNotFound,
})
const participantsResolve = defineOperation({
  id: 'participants.resolve',
  kind: 'query',
  input: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  output: Schema.Json,
})

/**
 * Thread t1 runs three turns: `r-lead` as Didi, `r-scout` a child of it as Scout, `r-self` a child of it as Didi again.
 * The directory knows Didi and Scout with their own glyphs and tones.
 */
const runs: Record<string, { readonly agent: string; readonly parentRunId?: string }> = {
  'r-lead': { agent: 'didi' },
  'r-scout': { agent: 'scout', parentRunId: 'r-lead' },
  'r-self': { agent: 'didi', parentRunId: 'r-lead' },
}
const directory: Record<string, { readonly name: string; readonly glyph: string; readonly tone: number | null }> = {
  didi: { name: 'Didi', glyph: 'flask', tone: 2 },
  scout: { name: 'Scout', glyph: 'search', tone: 5 },
}
const did = 'did:key:z6Mkinstall'

const runsFixture = (ids: ReadonlyArray<string>) =>
  definePlugin({
    id: 'runs-fixture',
    version: '1.0.0',
    operations: [runsList, runsGet, agentsGet],
    setup: Effect.succeed([
      contribute(runsList).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.succeed(
            input.threadId === 't1' && input.states?.includes('running') === true
              ? ids.map(runId => ({ runId, kind: 'agent.turn', threadId: 't1', state: 'running', createdAt: 1_000, updatedAt: 4_000 }))
              : [],
          ),
      }),
      contribute(runsGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input => {
          const run = runs[input.runId]
          return Effect.succeed({
            runId: input.runId,
            threadId: 't1',
            ...(run?.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
            input: { threadId: 't1', agent: run?.agent ?? 'nobody' },
          })
        },
      }),
      contribute(agentsGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input => {
          const agent = directory[input.id]
          return agent === undefined ? Effect.fail(new AgentNotFound({ id: input.id })) : Effect.succeed({ id: input.id, ...agent })
        },
      }),
    ]),
  })

/** The participants plugin's answer for an agent (M33): its name and `Profile.agent`, the identity every surface reads. */
const profiles = (asked: { readonly count: number }) =>
  definePlugin({
    id: 'participants-fixture',
    version: '1.0.0',
    operations: [participantsResolve],
    setup: Effect.succeed([
      contribute(participantsResolve).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            ;(asked as { count: number }).count += 1
            return {
              profiles: input.ids.map(id => {
                const handle = id.replace(/^agent:/u, '')
                const agent = directory[handle]
                return {
                  participant: id,
                  name: agent?.name ?? handle,
                  agent: id.startsWith('agent:') ? { identity: `agent:${handle}@${did}`, handle, glyph: agent?.glyph ?? '', tone: agent?.tone ?? null } : null,
                }
              }),
            }
          }),
      }),
    ]),
  })

const watchersOf = (ids: ReadonlyArray<string>, withProfiles: boolean) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(5_000)
    const asked = { count: 0 }
    const kernel = yield* makeKernelWithBus([runsFixture(ids), ...(withProfiles ? [profiles(asked)] : []), makePresencePlugin()])
    const { watchers } = yield* kernel.invoke(presenceList, { thread: 't1' }).pipe(withInvocation(alice))
    return { watchers: new Map(watchers.map(watcher => [watcher.participant, watcher] as const)), asked }
  })

describe('an agent in presence wears its identity (M35)', () => {
  it.effect('reads the agent’s name, glyph, tone and identity from its participant profile, the face rows and chips read', () =>
    Effect.gen(function* () {
      const { watchers, asked } = yield* watchersOf(['r-lead'], true)
      assert.deepStrictEqual(watchers.get('run:r-lead')?.agent, {
        id: 'didi',
        name: 'Didi',
        glyph: 'flask',
        tone: 2,
        identity: `agent:didi@${did}`,
      })
      assert.strictEqual(asked.count, 1, 'every agent of a read is resolved in one call')
    }).pipe(Effect.provide(database)),
  )

  it.effect('without a participants plugin, the directory still names it and no identity is invented', () =>
    Effect.gen(function* () {
      const { watchers } = yield* watchersOf(['r-lead'], false)
      assert.deepStrictEqual(watchers.get('run:r-lead')?.agent, { id: 'didi', name: 'Didi', glyph: 'flask', tone: 2 })
    }).pipe(Effect.provide(database)),
  )

  it.effect('a subagent run wears its parent’s face and says via whom; a child running as its parent is just its parent', () =>
    Effect.gen(function* () {
      const { watchers } = yield* watchersOf(['r-lead', 'r-scout', 'r-self'], true)
      assert.deepStrictEqual(watchers.get('run:r-scout')?.agent, {
        id: 'scout',
        name: 'Scout',
        glyph: 'flask',
        tone: 2,
        identity: `agent:didi@${did}`,
        via: { id: 'didi', name: 'Didi' },
      })
      assert.strictEqual(watchers.get('run:r-scout')?.name, 'Scout')
      assert.deepStrictEqual(watchers.get('run:r-self')?.agent, {
        id: 'didi',
        name: 'Didi',
        glyph: 'flask',
        tone: 2,
        identity: `agent:didi@${did}`,
      })
    }).pipe(Effect.provide(database)),
  )

  it.effect('a subagent wears its parent’s face from the directory alone when no participants plugin answers', () =>
    Effect.gen(function* () {
      const { watchers } = yield* watchersOf(['r-lead', 'r-scout'], false)
      assert.deepStrictEqual(watchers.get('run:r-scout')?.agent, {
        id: 'scout',
        name: 'Scout',
        glyph: 'flask',
        tone: 2,
        via: { id: 'didi', name: 'Didi' },
      })
    }).pipe(Effect.provide(database)),
  )
})

describe('Here now names a subagent by whose it is (M35)', () => {
  it('"Scout via Didi" for a subagent, the agent’s own name otherwise', () => {
    const face = { id: 'scout', name: 'Scout', glyph: '', tone: null }
    assert.strictEqual(Here.nameOf({ participant: 'run:r-scout', name: 'Scout', agent: { ...face, via: { id: 'didi', name: 'Didi' } } }), 'Scout via Didi')
    assert.strictEqual(Here.nameOf({ participant: 'run:r-scout', name: 'Scout', agent: face }), 'Scout')
    assert.strictEqual(Here.nameOf({ participant: 'ada', name: null, agent: null }), 'ada')
  })
})
