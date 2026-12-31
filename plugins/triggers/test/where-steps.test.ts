import type { WhereClause } from '@notrecode/runtime-contracts/trigger-spec'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Ref, type Schema } from 'effect'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { SqlClient } from 'effect/sql'
import { triggersCreate, triggersRunNow, triggersGet, triggersList } from '../src/index.ts'
import { Template } from '../src/template.ts'
import { as, boot, type Recorded, scratch } from './harness.ts'

type Json = typeof Schema.Json.Type

const event: Json = { key: null, subject: null, summary: 's', data: { state: 'failed', branch: 'main' } }

const check = (clauses: ReadonlyArray<WhereClause>) => Effect.runPromise(Template.matchesAll(clauses, event))

describe('where: compound conditions', () => {
  it('any: one matching branch is enough', async () => {
    assert.deepStrictEqual(
      await check([
        {
          any: [
            { path: 'data.state', equals: 'completed' },
            { path: 'data.state', equals: 'failed' },
          ],
        },
      ]),
      {
        ok: true,
        failed: null,
      },
    )
  })

  it('any: none matching fails with every branch reason', async () => {
    const result = await check([{ any: [{ path: 'data.state', equals: 'completed' }] }])
    assert.isFalse(result.ok)
    assert.match(result.failed ?? '', /none of/)
  })

  it('not: inverts one condition', async () => {
    const held = await check([{ path: 'data.branch', equals: 'main', not: true }])
    assert.isFalse(held.ok)
    assert.match(held.failed ?? '', /data\.branch: not .* failed/)
    assert.deepStrictEqual(await check([{ path: 'data.branch', equals: 'dev', not: true }]), { ok: true, failed: null })
  })

  it('mixed: plain conditions still AND with any groups', async () => {
    assert.deepStrictEqual(await check([{ path: 'data.branch', equals: 'main' }, { any: [{ path: 'data.state', equals: 'failed' }] }]), {
      ok: true,
      failed: null,
    })
    assert.isFalse((await check([{ path: 'data.branch', equals: 'dev' }, { any: [{ path: 'data.state', equals: 'failed' }] }])).ok)
  })

  it('shared clauses: numbers, ages and quantifiers over a list filter an event', async () => {
    const suite: Json = {
      key: null,
      subject: null,
      summary: 's',
      data: { failed: 2, finishedAt: '2026-12-19T09:00:00Z', checks: [{ state: 'passed' }, { state: 'failed' }, { state: 'failed' }] },
    }
    const now = Date.parse('2026-12-19T12:00:00Z')
    assert.deepStrictEqual(
      await Effect.runPromise(
        Template.matchesAll(
          [
            { path: 'data.failed', gt: 1 },
            { count: 'data.checks', where: [{ path: 'state', equals: 'failed' }], equals: 2 },
          ],
          suite,
        ),
      ),
      {
        ok: true,
        failed: null,
      },
    )
    const each = await Effect.runPromise(Template.matchesAll([{ each: 'data.checks', where: [{ path: 'state', equals: 'passed' }] }], suite))
    assert.isFalse(each.ok)
    assert.match(each.failed ?? '', /data\.checks\.1: state is failed, not passed/)
    assert.isTrue((await Effect.runPromise(Template.matchesAll([{ path: 'data.finishedAt', olderThan: '2 hours' }], suite, now))).ok)
    assert.isFalse((await Effect.runPromise(Template.matchesAll([{ path: 'data.finishedAt', olderThan: '2 hours' }], suite))).ok)
  })
})

describe('steps: one fire, several actions in order', () => {
  it.live('later steps read earlier outputs through {{steps.n}}', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'two steps',
          source: { type: 'timer', config: { every: '1h' } },
          action: {
            _tag: 'Steps',
            steps: [
              { _tag: 'Invoke', operation: 'fixture.record', input: { note: { n: 1 } } },
              { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{steps.0.participant}}' } },
            ],
          },
        }),
      )
      const fire = yield* kernel.invoke(triggersRunNow, { id: trigger.id })
      assert.strictEqual(fire.outcome, 'fired')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        [{ n: 1 }, `trigger:${trigger.id}`],
        'the second step read the first output',
      )
      assert.deepStrictEqual(fire.result, {
        steps: [
          { participant: `trigger:${trigger.id}`, correlationId: `trigger:${trigger.id}:${fire.id}` },
          { participant: `trigger:${trigger.id}`, correlationId: `trigger:${trigger.id}:${fire.id}` },
        ],
      })
      assert.match(fire.reason, /^timer: /)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a failing step says which one failed and that earlier steps already ran', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'broken second step',
          source: { type: 'timer', config: { every: '1h' } },
          action: {
            _tag: 'Steps',
            steps: [
              { _tag: 'Invoke', operation: 'fixture.record', input: { note: 'first' } },
              { _tag: 'Invoke', operation: 'fixture.missing', input: {} },
            ],
          },
        }),
      )
      const fire = yield* kernel.invoke(triggersRunNow, { id: trigger.id })
      assert.strictEqual(fire.outcome, 'failed')
      assert.match(fire.reason, /step 2 \(Invoke\) failed/)
      assert.match(fire.reason, /step 1 already ran/)
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        ['first'],
        'the first step ran and is not undone',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a compound where round-trips through the store and fires', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const where: ReadonlyArray<WhereClause> = [
        { path: 'data.branch', equals: 'main', not: true },
        {
          any: [
            { path: 'data.state', equals: 'passed' },
            { path: 'data.state', equals: 'failed' },
          ],
        },
      ]
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'compound',
          // A hand-fired trigger carries its own payload, so this source's fields are open: the template below reads a
          // path the script source can send, and the where clauses read the test event's own `data`.
          source: { type: 'script', config: { command: 'printf "%s\\n" started' } },
          where,
          action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: '{{event.data.state}}' } },
        }),
      )
      const stored = yield* kernel.invoke(triggersGet, { id: trigger.id })
      assert.deepStrictEqual(stored.where, where, 'the conditions decode back out of SQLite')
      const dry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, data: { branch: 'main', state: 'passed' }, dryRun: true })
      assert.match(dry.reason, /where would skip it: data\.branch: not \(equals: main\) failed/)
      const fire = yield* kernel.invoke(triggersRunNow, { id: trigger.id, data: { branch: 'dev', state: 'failed' } })
      assert.strictEqual(fire.outcome, 'fired')
      assert.deepStrictEqual(
        (yield* Ref.get(calls)).map(call => call.note),
        ['failed'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a pattern that cannot run is refused with what to write; one saved before stays on, lets no event through and says why', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const spec = (matches: string) => ({
        name: 'no drafts',
        source: { type: 'script', config: { command: 'printf "%s\\n" started' } },
        where: [{ path: 'data.title', matches, not: true }],
        action: { _tag: 'Invoke' as const, operation: 'fixture.record', input: { note: 'ran' } },
      })
      const refused = yield* Effect.flip(as(kernel.invoke(triggersCreate, spec('^(?!draft)'))))
      assert.match(refused.message, /^where\.data\.title: .*`\(\?!` looks ahead or behind/u)

      const trigger = yield* as(kernel.invoke(triggersCreate, spec('^draft')))
      assert.isNull((yield* kernel.invoke(triggersGet, { id: trigger.id })).problem)
      const saved = JSON.stringify([{ path: 'data.title', matches: '^(?!draft)', not: true }])
      yield* Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`UPDATE triggers SET conditions = ${saved} WHERE id = ${trigger.id}`).pipe(
        Effect.provide(SqlitePlatform.node({ filename: db })),
      )
      const dry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, data: { title: 'draft: x' }, dryRun: true })
      assert.match(dry.reason, /where would skip it: data\.title: .*looks ahead or behind/u)
      const triggers = yield* kernel.invoke(triggersList, {})
      assert.deepStrictEqual(
        triggers.map(listed => [listed.id, listed.enabled, listed.nextAt]),
        [[trigger.id, true, null]],
        'it is neither deleted nor switched off',
      )
      assert.match(triggers[0]?.problem ?? '', /^where\.data\.title: .*`not: true`/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a wake inside Steps must name an existing thread', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const kernel = yield* boot({ db, calls })
      const created = yield* Effect.result(
        as(
          kernel.invoke(triggersCreate, {
            name: 'wake a missing thread',
            source: { type: 'timer', config: { every: '1h' } },
            action: {
              _tag: 'Steps',
              steps: [
                { _tag: 'Invoke', operation: 'fixture.record', input: { note: 'first' } },
                { _tag: 'Wake', threadId: 'thr_missing' },
              ],
            },
          }),
        ),
      )
      assert.strictEqual(created._tag, 'Failure')
      assert.match(created._tag === 'Failure' ? created.failure.message : '', /wake target thread thr_missing does not exist/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
