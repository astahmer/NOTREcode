import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Cause, Effect, Exit, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  BetterUiConflict,
  BetterUiNotFound,
  BetterUiStorageFailure,
  betteruiCheck,
  betteruiSavedList,
  betteruiSavedRemove,
  betteruiSavedSave,
  betteruiStateGet,
  betteruiStatePut,
} from '../src/contracts.ts'
import { ProgramCheck } from '../src/check.ts'
import { betteruiPlugin } from '../src/plugin.ts'
import { makeStore } from '../src/store.ts'
import { temporaryDatabase } from '@notrecode/kernel-test/database'

/** A fresh SQLite file per test; scoped to the test that created it. */
const database = temporaryDatabase('betterui.db')

const program = (title: string) => `root = Card("${title}", [Text("hello")])`
const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const error = exit.cause.reasons.find(Cause.isFailReason)
  if (error === undefined) throw new Error('expected a typed failure')
  return error.error
}

describe('betterui.check', () => {
  it.effect('lists canonical components in first-use order, unknown names and lines left out', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([betteruiPlugin()])
      const good = yield* kernel.invoke(betteruiCheck, {
        source: 'root = Card("Trip", [Text("hi"), Button("Go", reply("go")), Text("again")])',
      })
      assert.deepStrictEqual(good, { ok: true, cardId: null, components: ['Card', 'Text', 'Button'], unknown: [], diagnostics: [] })

      const bad = yield* kernel.invoke(betteruiCheck, { source: 'root = Card("T", [Sparkle("x")])\nthis is not a statement' })
      assert.strictEqual(bad.ok, false)
      assert.deepStrictEqual(bad.unknown, ['Sparkle'])
      assert.isAbove(bad.diagnostics.length, 0)

      const nothing = yield* kernel.invoke(betteruiCheck, { source: 'x = 1' })
      assert.strictEqual(nothing.ok, false, 'a program without a drawing root is not ok')
    }).pipe(Effect.provide(database)),
  )
})

describe('betterui card state', () => {
  it.effect('starts empty, bumps the revision per write and refuses a stale write with the current state', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernel([betteruiPlugin()])
      const key = { threadId: 't1', cardKey: 'hash:0123456789abcdef' }
      const fresh = yield* kernel.invoke(betteruiStateGet, key)
      assert.deepStrictEqual(fresh, {
        ...key,
        card: { vars: {}, initials: {} },
        shared: { vars: {}, initials: {} },
        locked: false,
        answered: [],
        revision: 0,
      })

      const written = yield* kernel.invoke(betteruiStatePut, {
        ...key,
        expectedRevision: 0,
        card: { vars: { n: 2 }, initials: { n: 1 } },
        shared: { vars: { team: 'blue' }, initials: {} },
        locked: true,
        answered: ['Yes'],
      })
      assert.strictEqual(written.revision, 1)
      assert.deepStrictEqual(yield* kernel.invoke(betteruiStateGet, key), written)

      const stale = yield* Effect.exit(kernel.invoke(betteruiStatePut, { ...key, expectedRevision: 0, locked: false }))
      const conflict = failure(stale)
      assert.instanceOf(conflict, BetterUiConflict)
      assert.deepStrictEqual(conflict.current, written, 'the conflict carries the current state')

      const other = yield* kernel.invoke(betteruiStateGet, { threadId: 't1', cardKey: 'id:second' })
      assert.deepStrictEqual(other.shared, { vars: { team: 'blue' }, initials: {} }, 'shared state is per thread, across cards')
      assert.strictEqual(other.revision, 0)
      const elsewhere = yield* kernel.invoke(betteruiStateGet, { threadId: 't2', cardKey: key.cardKey })
      assert.deepStrictEqual(elsewhere.shared.vars, {}, 'another thread starts with its own shared state')
    }).pipe(Effect.provide(database)),
  )

  it.effect('never stores a secret variable, in either scope', () =>
    Effect.gen(function* () {
      yield* makeKernel([betteruiPlugin()])
      const store = makeStore(yield* SqlClient.SqlClient)
      const put = yield* store.putState({
        threadId: 't1',
        cardKey: 'id:login',
        expectedRevision: 0,
        card: { vars: { user: 'ada', pin: '1234' }, initials: { user: '', pin: '' } },
        shared: { vars: { token: 'abc', team: 'x' }, initials: {} },
        secrets: ['$pin', 'token'],
      })
      assert.deepStrictEqual(put.card, { vars: { user: 'ada' }, initials: { user: '' } })
      assert.deepStrictEqual(put.shared, { vars: { team: 'x' }, initials: {} })
      const read = yield* store.getState({ threadId: 't1', cardKey: 'id:login' })
      assert.deepStrictEqual(read.card.vars, { user: 'ada' })
      assert.deepStrictEqual(read.shared.vars, { team: 'x' })

      const saved = yield* store.save({ source: program('Login'), vars: { user: 'ada', pin: '1234' }, secrets: ['pin'] })
      assert.deepStrictEqual(saved.vars, { user: 'ada' })
    }).pipe(Effect.provide(database)),
  )
})

describe('betterui saved cards', () => {
  it.effect('lists newest first, searches title and source case-insensitively, dedupes per thread and needs a drawing program', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([betteruiPlugin()])
      yield* TestClock.setTime(1_000)
      const trip = yield* kernel.invoke(betteruiSavedSave, { source: program('Trip plan'), threadId: 't1' })
      assert.strictEqual(trip.title, 'Trip plan', 'the title defaults to the root card title')
      yield* TestClock.setTime(2_000)
      const budget = yield* kernel.invoke(betteruiSavedSave, { title: '  Budget  ', source: 'root = Card("B", [Metric("Spend", 12)])' })
      assert.strictEqual(budget.title, 'Budget')
      assert.strictEqual(budget.threadId, null)

      const again = yield* kernel.invoke(betteruiSavedSave, { source: program('Trip plan'), threadId: 't1', vars: { n: 1 } })
      assert.strictEqual(again.id, trip.id, 'the same program from the same thread is one saved card')
      const otherThread = yield* kernel.invoke(betteruiSavedSave, { source: program('Trip plan'), threadId: 't2' })
      assert.notStrictEqual(otherThread.id, trip.id)

      const all = yield* kernel.invoke(betteruiSavedList, {})
      assert.deepStrictEqual(
        all.cards.map(card => card.id),
        [otherThread.id, budget.id, trip.id],
      )
      assert.deepStrictEqual(all.cards[2]?.vars, { n: 1 }, 'saving again refreshes the snapshot')

      const byTitle = yield* kernel.invoke(betteruiSavedList, { search: 'BUDGET' })
      assert.deepStrictEqual(
        byTitle.cards.map(card => card.id),
        [budget.id],
      )
      const bySource = yield* kernel.invoke(betteruiSavedList, { search: 'metric(' })
      assert.deepStrictEqual(
        bySource.cards.map(card => card.id),
        [budget.id],
      )
      assert.strictEqual((yield* kernel.invoke(betteruiSavedList, { limit: 1 })).cards.length, 1)

      const empty = failure(yield* Effect.exit(kernel.invoke(betteruiSavedSave, { source: 'x = 1' })))
      assert.instanceOf(empty, BetterUiNotFound)

      assert.deepStrictEqual(yield* kernel.invoke(betteruiSavedRemove, { id: budget.id, confirm: true }), { removed: budget.id })
      assert.instanceOf(failure(yield* Effect.exit(kernel.invoke(betteruiSavedRemove, { id: budget.id, confirm: true }))), BetterUiNotFound)
      assert.strictEqual((yield* kernel.invoke(betteruiSavedList, {})).cards.length, 2)
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses a pin past maxSaved with a hint, but still refreshes an existing one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([betteruiPlugin({ maxSaved: 2 })])
      yield* kernel.invoke(betteruiSavedSave, { source: program('One') })
      yield* kernel.invoke(betteruiSavedSave, { source: program('Two') })
      const refused = failure(yield* Effect.exit(kernel.invoke(betteruiSavedSave, { source: program('Three') })))
      assert.instanceOf(refused, BetterUiStorageFailure)
      assert.include(refused.hint, 'delete')
      const refreshed = yield* kernel.invoke(betteruiSavedSave, { source: program('One'), title: 'Uno' })
      assert.strictEqual(refreshed.title, 'Uno')
    }).pipe(Effect.provide(database)),
  )
})

describe('the betterui skill', () => {
  it.effect('teaches only programs that check clean', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const skill = yield* fs.readFileString(decodeURIComponent(new URL('../skill/betterui/SKILL.md', import.meta.url).pathname))
      const programs = [...skill.matchAll(/^<!--betterui\n([\s\S]*?)^-->$/gmu)].map(match => match[1] ?? '')
      assert.isAbove(programs.length, 10)
      assert.notMatch(skill, /^```betterui$/mu, 'the skill teaches the comment, never a fence')
      for (const source of programs) {
        const result = ProgramCheck.check(source)
        assert.deepStrictEqual({ ok: result.ok, unknown: result.unknown, diagnostics: result.diagnostics }, { ok: true, unknown: [], diagnostics: [] }, source)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
