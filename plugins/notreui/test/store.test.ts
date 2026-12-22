import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Cause, Effect, Exit, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  NotreUiConflict,
  NotreUiNotFound,
  NotreUiStorageFailure,
  notreuiCheck,
  notreuiSavedList,
  notreuiSavedRemove,
  notreuiSavedSave,
  notreuiStateGet,
  notreuiStatePut,
} from '../src/contracts.ts'
import { ProgramCheck } from '../src/check.ts'
import { upstreamPrograms } from './upstream-programs.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import { makeStore } from '../src/store.ts'
import { temporaryDatabase } from '@notrecode/kernel-test/database'

/** A fresh SQLite file per test; scoped to the test that created it. */
const database = temporaryDatabase('notreui.db')

const program = (title: string) => `root = Card("${title}", [Text("hello")])`
const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error('expected a failure')
  const error = exit.cause.reasons.find(Cause.isFailReason)
  if (error === undefined) throw new Error('expected a typed failure')
  return error.error
}

describe('notreui.check', () => {
  it.effect('lists canonical components in first-use order, unknown names and lines left out', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin()])
      const good = yield* kernel.invoke(notreuiCheck, {
        source: 'root = Card("Trip", [Text("hi"), Button("Go", reply("go")), Text("again")])',
      })
      assert.deepStrictEqual(good, { ok: true, cardId: null, components: ['Card', 'Text', 'Button'], unknown: [], diagnostics: [], problems: [], warnings: [] })

      const bad = yield* kernel.invoke(notreuiCheck, { source: 'root = Card("T", [Sparkle("x")])\nthis is not a statement' })
      assert.strictEqual(bad.ok, false)
      assert.deepStrictEqual(bad.unknown, ['Sparkle'])
      assert.isAbove(bad.diagnostics.length, 0)

      const typos = yield* kernel.invoke(notreuiCheck, {
        source: 'root = Card("T", [Sparkle("x"), StackBarChart(["a"], []), Text(mony(3)), Text(totl), Zzzqx("y")])\ntotal = 4',
      })
      assert.deepStrictEqual(typos.warnings, [
        'Sparkle is not a component: did you mean Sparkline?',
        'StackBarChart is not a component: did you mean StackedBarChart?',
        'Zzzqx is not a component: see the notreui skill for the catalog.',
        'mony is not a helper: did you mean money?',
        'totl is not a name this program defines: did you mean total?',
      ])

      const asks = yield* kernel.invoke(notreuiCheck, { source: 'root = Card("T", [Choice(["A", "B"]), Form([Input("Name", $name)])])\n$name = ""' })
      assert.deepStrictEqual(asks.unknown, ['Choice', 'Form'])
      assert.deepStrictEqual(asks.warnings, [
        'Choice is not in NOTREui: a card shows, it does not ask. To ask the person, call questions.ask and wait for the answer.',
        'Form is not in NOTREui: a card shows, it does not ask. To ask the person, call questions.ask and wait for the answer.',
      ])

      const ignored = yield* kernel.invoke(notreuiCheck, {
        source:
          'root = Card("T", [Badge("Live", "#22c55e"), LineChart(["a"], [Series("1", [1]), Series("2", [1]), Series("3", [1]), Series("4", [1]), Series("5", [1]), Series("6", [1]), Series("7", [1])])], {theme: "ocean"})',
      })
      assert.strictEqual(ignored.ok, true, 'warnings do not fail a program')
      assert.strictEqual(ignored.warnings.length, 3)
      assert.match(ignored.warnings.join('\n'), /#22c55e.*graph-1/u)
      assert.match(ignored.warnings.join('\n'), /theme option is ignored/u)
      assert.match(ignored.warnings.join('\n'), /LineChart has more than 6 series/u)

      const nothing = yield* kernel.invoke(notreuiCheck, { source: 'x = 1' })
      assert.strictEqual(nothing.ok, false, 'a program without a drawing root is not ok')
    }).pipe(Effect.provide(database)),
  )
})

describe('the values notreui.check reads', () => {
  const problemsOf = (expr: string) => ProgramCheck.check(`root = Card("T", [${expr}])`)

  it.each([
    ['Metric()', /Metric has no value/u],
    ['Metric("Orders")', /Metric "Orders" has no value/u],
    ['Metric("Orders", {a: 1})', /Metric "Orders" has no value/u],
    ['Metric("Orders", 5, {a: 1})', /leaves its change out/u],
    ['Metrics([["Orders"]])', /Metric "Orders" has no value/u],
    ['Metric("Orders", 5, "+1%", [1, "lots"])', /Metric trend: "lots" is not a number and draws as 0/u],
    ['AreaChart("Day", ["Mon"], [Series("A", "lots")])', /AreaChart: "lots" is not a number/u],
    ['BarChart([["Mon", "48K"], ["Tue", compact(12400)]])', /BarChart: "48K", "12.4K" are not numbers and draw as 0/u],
    ['StackedBarChart(["Mon"], [["A", ["1", "x"]]])', /StackedBarChart: "x" is not a number/u],
    ['LineChart("Day", {labels: ["Mon"]})', /LineChart draws nothing/u],
    ['DonutChart("Share", ["New", "Old"])', /DonutChart draws nothing/u],
    ['BarList([["A", "many"]])', /BarList: "many"/u],
    ['Sparkline([1, "up"])', /Sparkline: "up"/u],
    ['ScatterChart([Series("A", [[1, "high"]])])', /ScatterChart: "high"/u],
    ['Heatmap(["r"], ["c"], [["hot"]])', /Heatmap: "hot"/u],
    ['Progress("Upload")', /Progress draws nothing/u],
    ['Ring("Quota", "most")', /Ring draws nothing/u],
    ['Table("Orders")', /Table draws nothing/u],
  ])('fails %s and says how to write it', (expr, expected) => {
    const result = problemsOf(expr)
    assert.strictEqual(result.ok, false)
    assert.match(result.problems.join('\n'), expected)
  })

  it.each([
    'BarChart([["Mon", "$1,240.50"], ["Tue", "12 %"], ["Wed", money(48210, "€")]])',
    'BarChart({Mon: 3, Tue: 5})',
    'LineChart([["Mon", 3, 5], ["Tue", 4, 6]], ["A", "B"])',
    'LineChart("Day", ["Mon"], [{name: "A", values: [1]}])',
    'Heatmap([[1, null], ["", 2]])',
    'Progress(64)',
    'Gauge("72%", "ok", "success")',
    'Table([["Name", "Age"], ["Ana", 3]])',
    'DataTable("People", ["Name"], [["Ana"]], {search: false})',
    'BarChart("Picked", [])',
    'Metric("Picked", null)',
  ])('accepts %s, a shape the card draws or an empty start', expr => {
    assert.deepStrictEqual(problemsOf(expr).problems, [])
  })

  it('finds nothing wrong in the upstream sample programs', () => {
    const wrong = Object.entries(upstreamPrograms).flatMap(([name, source]) => ProgramCheck.check(source).problems.map(problem => `${name}: ${problem}`))
    assert.deepStrictEqual(wrong, [])
  })

  it('fails a misspelled component', () => {
    assert.strictEqual(problemsOf('Text("hi"), Tabel(["A"], [["b"]])').ok, false)
  })
})

describe('notreui card state', () => {
  it.effect('starts empty, bumps the revision per write and refuses a stale write with the current state', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const kernel = yield* makeKernel([notreuiPlugin()])
      const key = { threadId: 't1', cardKey: 'hash:0123456789abcdef' }
      const fresh = yield* kernel.invoke(notreuiStateGet, key)
      assert.deepStrictEqual(fresh, {
        ...key,
        card: { vars: {}, initials: {} },
        shared: { vars: {}, initials: {} },
        locked: false,
        answered: [],
        revision: 0,
      })

      const written = yield* kernel.invoke(notreuiStatePut, {
        ...key,
        expectedRevision: 0,
        card: { vars: { n: 2 }, initials: { n: 1 } },
        shared: { vars: { team: 'blue' }, initials: {} },
        locked: true,
        answered: ['Yes'],
      })
      assert.strictEqual(written.revision, 1)
      assert.deepStrictEqual(yield* kernel.invoke(notreuiStateGet, key), written)

      const stale = yield* Effect.exit(kernel.invoke(notreuiStatePut, { ...key, expectedRevision: 0, locked: false }))
      const conflict = failure(stale)
      assert.instanceOf(conflict, NotreUiConflict)
      assert.deepStrictEqual(conflict.current, written, 'the conflict carries the current state')

      const other = yield* kernel.invoke(notreuiStateGet, { threadId: 't1', cardKey: 'id:second' })
      assert.deepStrictEqual(other.shared, { vars: { team: 'blue' }, initials: {} }, 'shared state is per thread, across cards')
      assert.strictEqual(other.revision, 0)
      const elsewhere = yield* kernel.invoke(notreuiStateGet, { threadId: 't2', cardKey: key.cardKey })
      assert.deepStrictEqual(elsewhere.shared.vars, {}, 'another thread starts with its own shared state')
    }).pipe(Effect.provide(database)),
  )

  it.effect('never stores a secret variable, in either scope', () =>
    Effect.gen(function* () {
      yield* makeKernel([notreuiPlugin()])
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

describe('notreui saved cards', () => {
  it.effect('lists newest first, searches title and source case-insensitively, dedupes per thread and needs a drawing program', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin()])
      yield* TestClock.setTime(1_000)
      const trip = yield* kernel.invoke(notreuiSavedSave, { source: program('Trip plan'), threadId: 't1' })
      assert.strictEqual(trip.title, 'Trip plan', 'the title defaults to the root card title')
      yield* TestClock.setTime(2_000)
      const budget = yield* kernel.invoke(notreuiSavedSave, { title: '  Budget  ', source: 'root = Card("B", [Metric("Spend", 12)])' })
      assert.strictEqual(budget.title, 'Budget')
      assert.strictEqual(budget.threadId, null)

      const again = yield* kernel.invoke(notreuiSavedSave, { source: program('Trip plan'), threadId: 't1', vars: { n: 1 } })
      assert.strictEqual(again.id, trip.id, 'the same program from the same thread is one saved card')
      const otherThread = yield* kernel.invoke(notreuiSavedSave, { source: program('Trip plan'), threadId: 't2' })
      assert.notStrictEqual(otherThread.id, trip.id)

      const all = yield* kernel.invoke(notreuiSavedList, {})
      assert.deepStrictEqual(
        all.cards.map(card => card.id),
        [otherThread.id, budget.id, trip.id],
      )
      assert.deepStrictEqual(all.cards[2]?.vars, { n: 1 }, 'saving again refreshes the snapshot')

      const byTitle = yield* kernel.invoke(notreuiSavedList, { search: 'BUDGET' })
      assert.deepStrictEqual(
        byTitle.cards.map(card => card.id),
        [budget.id],
      )
      const bySource = yield* kernel.invoke(notreuiSavedList, { search: 'metric(' })
      assert.deepStrictEqual(
        bySource.cards.map(card => card.id),
        [budget.id],
      )
      assert.strictEqual((yield* kernel.invoke(notreuiSavedList, { limit: 1 })).cards.length, 1)

      const empty = failure(yield* Effect.exit(kernel.invoke(notreuiSavedSave, { source: 'x = 1' })))
      assert.instanceOf(empty, NotreUiNotFound)

      assert.deepStrictEqual(yield* kernel.invoke(notreuiSavedRemove, { id: budget.id, confirm: true }), { removed: budget.id })
      assert.instanceOf(failure(yield* Effect.exit(kernel.invoke(notreuiSavedRemove, { id: budget.id, confirm: true }))), NotreUiNotFound)
      assert.strictEqual((yield* kernel.invoke(notreuiSavedList, {})).cards.length, 2)
    }).pipe(Effect.provide(database)),
  )

  it.effect('refuses a pin past maxSaved with a hint, but still refreshes an existing one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin({ maxSaved: 2 })])
      yield* kernel.invoke(notreuiSavedSave, { source: program('One') })
      yield* kernel.invoke(notreuiSavedSave, { source: program('Two') })
      const refused = failure(yield* Effect.exit(kernel.invoke(notreuiSavedSave, { source: program('Three') })))
      assert.instanceOf(refused, NotreUiStorageFailure)
      assert.include(refused.hint, 'delete')
      const refreshed = yield* kernel.invoke(notreuiSavedSave, { source: program('One'), title: 'Uno' })
      assert.strictEqual(refreshed.title, 'Uno')
    }).pipe(Effect.provide(database)),
  )
})

describe('the notreui skill', () => {
  it.effect('teaches only programs that check clean', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const skill = yield* fs.readFileString(decodeURIComponent(new URL('../skill/notreui/SKILL.md', import.meta.url).pathname))
      const programs = [...skill.matchAll(/^<!--notreui\n([\s\S]*?)^-->$/gmu)].map(match => match[1] ?? '')
      assert.isAbove(programs.length, 8)
      assert.notMatch(skill, /^```notreui$/mu, 'the skill teaches the comment, never a fence')
      for (const source of programs) {
        const result = ProgramCheck.check(source)
        assert.deepStrictEqual({ ok: result.ok, unknown: result.unknown, diagnostics: result.diagnostics }, { ok: true, unknown: [], diagnostics: [] }, source)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
