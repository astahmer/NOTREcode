// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { ThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import { IslandEvents } from '@notrecode/web-plugin'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Effect } from 'effect'
import type { TurnChild } from '../src/contracts.ts'
import { subagentsBand, threadSubagentsItem, turnSubagentsItem } from '../src/ui-metadata.ts'
import { SubagentLabels } from '../src/ui/subagent-labels.ts'
import turnSubagentsIsland, {
  AskStopTurnSubagent,
  CopyFailure,
  RecallTurnSubagents,
  RetryTurnSubagent,
  StopTurnSubagent,
  TurnSubagentRows,
  TurnSubagents,
  TurnSubagentsMessage,
  TurnSubagentsNoDeps,
} from '../src/ui/turn-subagents.ts'

/**
 * DSH's per-turn subagent rows under a turn (`timeline.turn.footer`): a header that folds the list, then one row per
 * subagent in the order they started, with its task, slug, duration and outcome in fixed tracks, and a press that opens it.
 */

const base = {
  startedAt: 1_000,
  finishedAt: null,
  result: null,
  detail: null,
  current: null,
  steps: [],
  model: null,
  retryBlockedBy: null,
  parent: null,
  depth: 0,
} as const
const delegated: TurnChild = {
  ...base,
  source: 'notrecode',
  id: 'run-a',
  name: 'apples',
  task: 'Count the apples',
  state: 'finished',
  result: 'apples: 3',
  detail: 'apples: 3\n\nCounted in the basket.',
  finishedAt: 9_000,
  threadId: 'child-a',
  callId: null,
}
const crashed: TurnChild = {
  ...base,
  source: 'notrecode',
  id: 'run-b',
  name: 'pears',
  task: 'Count the pears',
  state: 'failed',
  result: 'Failed · the model rejected the request',
  detail: 'ModelError: the request did not match',
  finishedAt: 4_000,
  threadId: 'child-b',
  callId: null,
}
const cli: TurnChild = {
  ...base,
  source: 'cli',
  id: 'toolu_1',
  name: 'Map delegation',
  task: 'Map the delegation plugin',
  state: 'running',
  threadId: null,
  callId: 'toolu_1',
}

/** The list's live read, after `asked` presses that asked for a fresh one. */
const rowsRead = (asked: number) => Subscription.keyOf('rows', [asked])

const row = (id: string) => Locator.attr('data-turn-subagent', id)
const part = (id: string, value: string) => Locator.inside(row(id), Locator.attr('data-part', value))

/** A turn's list whose header the person opened: one nobody pressed shows its header alone. */
const loaded = (rows: ReadonlyArray<TurnChild>) =>
  Effect.gen(function* () {
    StripFold.press('subagents', [{ panel: 'p1', thread: 'parent', turn: 'turn-1' }], true)
    const s = yield* HtmlScene.make(TurnSubagentsNoDeps, {})
    s.expectHas(RecallTurnSubagents.make()).resolve(RecallTurnSubagents, TurnSubagentsMessage.Missed())

    s.subscription(rowsRead(0), TurnSubagentsMessage.Loaded({ threadId: 'parent', runId: 'turn-1', rows, now: 66_000, docked: false, panel: 'p1' }))
    return s
  })

/** A coordinator thread's one row above the composer, as the page mounts it: told its thread, never a turn. */
const docked = (input: { readonly threadId: string; readonly rows: ReadonlyArray<TurnChild>; readonly panel?: string }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(TurnSubagentsNoDeps, {})
    const loadedWith = (rows: ReadonlyArray<TurnChild>) =>
      TurnSubagentsMessage.Loaded({
        threadId: input.threadId,
        runId: '',
        rows,
        now: 66_000,
        docked: true,
        panel: input.panel ?? 'p1',
      })
    s.expectHas(RecallTurnSubagents.make()).resolve(RecallTurnSubagents, TurnSubagentsMessage.Missed())
    s.subscription(rowsRead(0), loadedWith(input.rows))

    return {
      s,
      reads: (rows: ReadonlyArray<TurnChild>) => s.subscription(rowsRead(0), loadedWith(rows)),
    }
  })

// The page and this browser keep a strip's fold: each test starts with neither.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage.clear()
})

describe('the subagents under a turn', () => {
  it.effect("its slot items are a turn footer and the thread's row above the composer, and the module is the provided component", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(turnSubagentsItem, {
        _tag: 'SlotItem',
        plugin: 'delegation',
        slot: 'timeline.turn.footer',
        id: 'delegation.turn',
        title: 'Subagents of this turn',
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/turn-subagents' },
      })
      assert.deepStrictEqual(
        [threadSubagentsItem.slot, threadSubagentsItem.id, threadSubagentsItem.folds, threadSubagentsItem.source],
        ['thread.composer.dock', 'delegation.subagents', true, turnSubagentsItem.source],
        'the same list, folded into the thread’s line',
      )
      assert.strictEqual(turnSubagentsIsland.component, TurnSubagents)
      assert.strictEqual(turnSubagentsIsland.events, IslandEvents)
    }),
  )

  it.effect('the summary names the total with its noun, then the failed, the running and the finished counts', () =>
    Effect.sync(() => {
      assert.strictEqual(TurnSubagentRows.summary([delegated, crashed, cli]), '3 subagents · 1 failed · 1 running · 1 finished')
      const parked: TurnChild = { ...cli, id: 'parked', waitingOn: 'Wakes in 30m' }
      assert.strictEqual(TurnSubagentRows.summary([cli, parked]), '2 subagents · 1 running · 1 waiting', 'a parked one is not counted as running')
      assert.strictEqual(TurnSubagentRows.summary([delegated, crashed, { ...delegated, id: 'run-c' }]), '3 subagents · 1 failed · 2 finished')
      assert.strictEqual(TurnSubagentRows.summary([delegated]), '1 subagent · 1 finished')
    }),
  )

  it.effect('rows group by state, failed then running then finished, each group in the order it started', () =>
    Effect.gen(function* () {
      const later: TurnChild = { ...delegated, id: 'run-d', name: 'plums', task: 'Count the plums', startedAt: 2_000 }
      const s = yield* loaded([delegated, crashed, cli, later])
      s.expect(Locator.attr('id', 'turn-subagents-run-a')).toHaveText(/^Failed 1\s*pears.*Running 1\s*Map delegation.*Finished 2\s*apples.*plums/su)
      s.expect(Locator.attr('data-part', 'group')).toHaveCount(3)
      // One state names itself in the header's counts: no group heading repeats it.
      // Two that failed keep the list (all succeeded would fold it away): one state, no heading.
      const settled = yield* loaded([crashed, { ...crashed, id: 'run-f', threadId: 'child-f', name: 'figs', task: 'Count the figs', startedAt: 3_000 }])
      settled.expect(Locator.attr('data-part', 'group')).toBeAbsent()
      settled.expect(Locator.attr('id', 'turn-subagents-run-b')).toHaveText(/^pears.*figs/su)
    }),
  )

  it.effect('one duration format for every row, live while it runs', () =>
    Effect.sync(() => {
      assert.strictEqual(SubagentLabels.elapsed(delegated, 66_000), '8s', 'a settled row keeps its measured run, in whole seconds')
      assert.strictEqual(SubagentLabels.elapsed({ ...delegated, finishedAt: 9_400 }, 0), '8s', 'never 8.4s')
      assert.strictEqual(SubagentLabels.elapsed({ ...crashed, finishedAt: 1_111 }, 0), '<1s', 'never 111ms')
      assert.strictEqual(SubagentLabels.elapsed({ ...delegated, finishedAt: 70_000 }, 0), '1m 09s')
      assert.strictEqual(SubagentLabels.elapsed(cli, 66_500), '1m 05s', 'a running row counts whole seconds')
      assert.strictEqual(SubagentLabels.elapsed(cli, 1_500), '<1s', 'a row that just started')
      // Owner 2026-12-24: "36h 57m" beside a turn minutes old read as stuck.
      const again: TurnChild = { ...cli, startedAt: 0, stateSince: 133_020_000 }
      assert.strictEqual(SubagentLabels.elapsed(again, 133_260_000), '4m 00s', 'the present state, not the age since its first turn')
      const { stateSince: _, ...unknown } = again
      assert.strictEqual(SubagentLabels.elapsed({ ...unknown, source: 'notrecode' }, 133_260_000), '', 'not known: no time, never the whole age')
      assert.strictEqual(SubagentLabels.elapsed({ ...again, finishedAt: 60_000 }, 133_260_000), '1m 00s', 'a settled one: all it took')
      assert.strictEqual(TurnSubagentRows.total([delegated, crashed], 66_000), '8s', 'the list: first start to last end')
      assert.strictEqual(TurnSubagentRows.total([delegated, cli], 66_500), '1m 05s', 'up to now while one runs')
    }),
  )

  it.effect('each row is one line: its name, what it came to, its model and its duration; the running one ticking and saying it runs', () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, crashed, cli])
      s.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '3 subagents · 1 failed · 1 running · 1 finished')
      s.expect(Locator.attr('data-part', 'summary')).toHaveText(/^3 subagents\s*1 failed\s*1 running\s*1 finished\s*1m 05s$/u)
      // The list's whole time closes the header, on the rows' duration column; the card names its turn.
      s.expect(Locator.inside(Locator.attr('data-part', 'summary'), Locator.attr('data-part', 'elapsed'))).toHaveText('1m 05s')
      s.expect(Locator.attr('data-turn-subagents', '3')).toHaveAttribute('data-turn-subagents-run', 'turn-1')
      s.expect(Locator.attr('data-part', 'count')).toHaveText('3 subagents')
      // One row already shows its own time: the header does not repeat it.
      const single = yield* loaded([delegated])
      single.expect(Locator.attr('data-part', 'elapsed')).toBeAbsent()
      s.expect(row('run-a')).toHaveAttribute('data-state', 'finished')
      // dshfiles' dock row: the name, then what it came to; the task waits in the opened row.
      s.expect(row('run-a')).toHaveText(/^apples\s*apples: 3\s*8s$/u)
      s.expect(part('run-a', 'name')).toHaveText('apples')
      s.expect(part('run-a', 'task')).toBeAbsent()
      s.expect(part('run-a', 'outcome')).toHaveText('apples: 3')
      s.expect(part('run-a', 'duration')).toHaveText('8s')
      s.expect(row('run-b')).toHaveAttribute('data-state', 'failed')
      s.expect(part('run-b', 'outcome')).toHaveText('Failed · the model rejected the request')
      s.expect(part('run-b', 'outcome')).toHaveAttribute('data-state', 'failed')
      // A CLI subagent's step is its CLI's own: the row says only that it runs.
      s.expect(part('toolu_1', 'outcome')).toHaveText('Running')
      s.expect(row('toolu_1')).toHaveAttribute('aria-label', 'Map delegation: Map the delegation plugin, Running, 1m in all · last step 1m ago')
      s.expect(part('toolu_1', 'duration')).toHaveText('1m in all · last step 1m ago')
      // Every row shows whether it is open: a chevron that points down (opens here), turned up by its aria-expanded, never
      // a right arrow (that one would promise a page).
      for (const id of ['run-a', 'run-b', 'toolu_1']) s.expect(part(id, 'chevron')).toHaveAttribute('class', new RegExp(iconMasks.chevronDown, 'u'))
      assert.include([...s.subscriptions], 'tick')
      s.subscription('tick', TurnSubagentsMessage.Ticked({ now: 130_000 }))
      s.expect(part('toolu_1', 'duration')).toHaveText('2m in all · last step 2m ago')
    }),
  )

  // Owner 2026-12-25: the time since the last step, and how long the subagent has existed; a narrow row opens to the second.
  it.effect('a live row says how long it has existed and when its last step was; its opened row repeats both', () =>
    Effect.gen(function* () {
      const day = 86_400_000
      const now = 3 * day
      const child: TurnChild = { ...delegated, id: 'run-l', state: 'running', result: null, detail: null, finishedAt: null, startedAt: day }
      const whole = (row: TurnChild) => SubagentLabels.liveTimes(row, now).whole
      const minutes = (count: number) => now - count * 60_000
      assert.strictEqual(whole({ ...child, stateSince: minutes(50), lastStepAt: minutes(14) }), '2d in all · last step 14m ago')
      assert.strictEqual(
        whole({ ...child, stateSince: minutes(3), lastStepAt: minutes(14) }),
        '2d in all · last step 3m ago',
        'a new turn is newer than its old step',
      )
      assert.strictEqual(whole(child), '2d in all', 'an unknown last step is not said, nor its age in its place')
      const stepped: TurnChild = { ...cli, startedAt: day, steps: [{ kind: 'text', text: 'Read a file', state: 'finished', at: minutes(9) }] }
      assert.strictEqual(whole(stepped), '2d in all · last step 9m ago')

      const s = yield* loaded([cli])
      s.expect(part('toolu_1', 'times')).toBeAbsent()
      s.click(row('toolu_1'))
      s.expect(Locator.attr('data-part', 'times')).toHaveText('Time1m in all · last step 1m ago')
    }),
  )

  // Owner 2026-12-12: the rows named the model, not which login paid for it.
  it.effect("a CLI subagent's row names the account its turn ran as, after its model", () =>
    Effect.gen(function* () {
      const s = yield* loaded([{ ...cli, model: 'claude-opus-5-5', account: 'Claude Alex' }, delegated])
      s.expect(part('toolu_1', 'account')).toHaveText('· Claude Alex')
      s.expect(part('run-a', 'account')).toBeAbsent()
    }),
  )

  // Owner 2026-12-21: "Still running after the turn" read as finished but stuck; a live turn is at work, whenever it runs.
  it.effect('a running delegation says it works and the tool call it is on', () =>
    Effect.gen(function* () {
      const suite: TurnChild = { ...delegated, id: 'run-s', state: 'running', result: null, detail: null, finishedAt: null, current: 'Run sleep 30' }
      const s = yield* loaded([suite])
      s.expect(part('run-s', 'outcome')).toHaveText('Running · Run sleep 30')
    }),
  )

  it.effect('a child still at work after its turn ended says it works, muted', () =>
    Effect.gen(function* () {
      const s = yield* loaded([cli, delegated])
      s.expect(part('toolu_1', 'outcome')).toHaveText('Running')
      s.expect(part('run-a', 'outcome')).toHaveText('apples: 3')
    }),
  )

  it.effect('a child parked on its background work says what it waits on, with a clock, not the running dot', () =>
    Effect.gen(function* () {
      const parked: TurnChild = {
        ...delegated,
        id: 'run-w',
        state: 'running',
        result: null,
        detail: null,
        finishedAt: null,
        current: 'Run the fleet check',
        waitingOn: 'Run the unit tests',
      }
      const s = yield* loaded([parked])
      s.expect(part('run-w', 'outcome')).toHaveText('Waiting · Run the unit tests')
      s.expect(part('run-w', 'glyph')).toHaveAttribute('class', new RegExp(iconMasks.clock, 'u'))
      s.expect(row('run-w')).toHaveAttribute('data-state', 'waiting')
      // The command a wait watches is a detail: only the opened row has it.
      const polls = yield* loaded([{ ...parked, waitingOn: '“The dialog is on main”', waitDetail: 'poll landq.sh status every 60s' }])
      polls.expect(part('run-w', 'outcome')).toHaveText('Waiting for: “The dialog is on main”')
      polls.click(row('run-w'))
      polls
        .expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-w'), Locator.attr('data-part', 'detail')))
        .toHaveText(/poll landq\.sh status every 60s/u)
    }),
  )

  it.effect('a waiting group resumes by itself only when every wait in it has a set wake; one unknown wait says only that it waits', () =>
    Effect.gen(function* () {
      const live = { ...delegated, state: 'running', result: null, detail: null, finishedAt: null } as const
      const timed: TurnChild = { ...live, id: 'run-t', waitingOn: 'Wakes in 30m', resumesItself: true }
      const job: TurnChild = { ...live, id: 'run-j', threadId: 'child-j', name: 'plums', waitingOn: 'Run the unit tests' }
      const list = Locator.attr('id', 'turn-subagents-run-b')
      const known = yield* loaded([crashed, timed])
      known.expect(list).toHaveText(/Waiting 1 · resumes by itself/u)
      const mixed = yield* loaded([crashed, timed, job])
      // Under the heading a row gives its reason alone; its name for a screen reader keeps the state.
      mixed.expect(part('run-j', 'outcome')).toHaveText('Run the unit tests')
      mixed.expect(row('run-j')).toHaveAttribute('aria-label', /Waiting · Run the unit tests/u)
      mixed.expect(list).toHaveText(/^Failed.*Waiting 2(?!.*by (?:itself|themselves)).*plums/su)
    }),
  )

  // Owner 2026-12-13: folded, "1 subagent · 1 running" said nothing of what runs or for how long.
  it.effect('folded, the header names the first running subagents with their model and time, then +N', () =>
    Effect.gen(function* () {
      const running = (id: string, model: string): TurnChild => ({ ...cli, id, callId: id, name: id, model, startedAt: 6_000 })
      const s = yield* loaded([running('a', 'claude-code/claude-opus-5-5'), running('b', 'haiku'), running('c', 'sonnet'), running('d', 'haiku')])
      const head = Locator.attr('data-part', 'summary')
      s.expect(Locator.attr('data-part', 'preview')).toBeAbsent()
      s.click(head)
      s.expect(Locator.attr('data-preview', 'a')).toHaveText('claude-opus-5-51m')
      s.expect(Locator.attr('data-preview', 'c')).toExist()
      s.expect(Locator.attr('data-preview', 'd')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'preview-more')).toHaveText('+1')
    }),
  )

  it.effect('the header folds the list to itself and opens it again', () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, crashed])
      const head = Locator.attr('data-part', 'summary')
      s.expect(head).toHaveAttribute('aria-expanded', 'true')
      s.click(head)
      s.expect(head).toHaveAttribute('aria-expanded', 'false')
      s.expect(row('run-a')).toBeAbsent()
      s.click(head)
      s.expect(row('run-a')).toHaveAttribute('data-state', 'finished')
    }),
  )

  it.effect('a row opens in place to its whole task and closing message; a failed one keeps its verdict, its raw error below', () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, crashed, cli])
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-a'), Locator.attr('data-part', 'detail'))).toBeAbsent()
      s.click(row('run-a'))
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'true')
      s.expect(row('run-a')).toHaveAttribute('aria-controls', 'turn-subagent-body-run-a')
      // The whole task leads the opened row, the line keeps its outcome.
      s.expect(part('run-a', 'outcome')).toHaveText('apples: 3')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-a'), Locator.attr('data-part', 'task'))).toHaveText('Count the apples')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-a'), Locator.attr('data-part', 'detail'))).toHaveText(
        'apples: 3 Counted in the basket.',
      )
      s.click(row('run-b'))
      // Opened, a failed row's header still says how it ended in words; the raw error is the detail under it.
      s.expect(part('run-b', 'outcome')).toHaveText('Failed · the model rejected the request')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-b'), Locator.attr('data-part', 'detail'))).toHaveText(
        'ModelError: the request did not match',
      )
      s.click(row('run-a'))
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'false')
      s.expect(part('run-a', 'outcome')).toHaveText('apples: 3')
      // Each row opens on its own.
      s.expect(row('run-b')).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect("open, a delegation's Open thread opens its thread; a CLI subagent's call is its row's ↗ alone", () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, cli])
      s.click(row('run-a'))
      s.click(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-a'), Locator.attr('data-part', 'open'))).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }),
      )
      s.click(row('toolu_1'))
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-toolu_1'), Locator.attr('data-part', 'open'))).toBeAbsent()
      s.click(Locator.attr('data-turn-subagent-go', 'toolu_1')).emitted(
        IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'toolu_1' } }),
      )
    }),
  )

  it.effect('an open Claude Code subagent lists its own steps, newest last, and follows them as the list reloads', () =>
    Effect.gen(function* () {
      const working: TurnChild = {
        ...cli,
        current: 'Bash sleep 20; echo counted',
        steps: [
          { kind: 'text', text: 'Counting now.', state: 'finished', at: 1_100 },
          { kind: 'tool', text: 'Bash sleep 20; echo counted', state: 'running', at: 1_200 },
        ],
      }
      const s = yield* loaded([working])
      s.expect(part('toolu_1', 'outcome')).toHaveText('Running · Bash sleep 20; echo counted')
      s.click(row('toolu_1'))
      const steps = Locator.inside(Locator.attr('id', 'turn-subagent-body-toolu_1'), Locator.attr('data-part', 'steps'))
      // Drawn newest first in a reversed column, so the newest step reads last and stays in view.
      s.expect(steps).toHaveText(/^Bash sleep 20; echo counted\s*Counting now\.$/u)
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-toolu_1'), Locator.attr('data-part', 'detail'))).toBeAbsent()
      // It reported: the next read settles the steps and shows its answer under them.
      s.subscription(
        rowsRead(0),
        TurnSubagentsMessage.Loaded({
          threadId: 'parent',
          runId: 'turn-1',
          rows: [
            {
              ...working,
              state: 'finished',
              current: null,
              result: 'counted',
              detail: 'counted',
              finishedAt: 30_000,
              steps: [
                ...working.steps.slice(0, 1),
                { kind: 'tool', text: 'Bash sleep 20; echo counted', state: 'finished', at: 1_200 },
                { kind: 'text', text: 'counted', state: 'finished', at: 29_000 },
              ],
            },
          ],
          now: 66_000,
          docked: false,
          panel: 'p1',
        }),
      )
      s.expect(steps).toHaveText(/^counted\s*Bash sleep 20; echo counted\s*Counting now\.$/u)
      // A one-line answer reads whole on the outcome line: the opened row does not say it twice.
      s.expect(part('toolu_1', 'outcome')).toHaveText('counted')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-toolu_1'), Locator.attr('data-part', 'detail'))).toBeAbsent()
    }),
  )

  it.effect("each row names its model and has its own ↗: a delegation's thread, a CLI subagent's call", () =>
    Effect.gen(function* () {
      const s = yield* loaded([
        { ...delegated, model: 'anthropic/claude-opus-5-5' },
        { ...cli, model: 'haiku' },
      ])
      s.expect(part('run-a', 'model')).toHaveText('claude-opus-5-5')
      s.expect(part('toolu_1', 'model')).toHaveText('haiku')
      const go = (id: string) => Locator.attr('data-turn-subagent-go', id)
      s.click(go('run-a')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }))
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'false')
      s.click(go('toolu_1')).emitted(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'toolu_1' } }))
    }),
  )

  // Owner 2026-12-14: a row's ↗ opens the subagent's own thread as any other thread; a target beside it shows its call.
  it.effect("a CLI subagent with a thread of its own opens it from its row's ↗, and its call from the target", () =>
    Effect.gen(function* () {
      const s = yield* loaded([{ ...cli, turnRunId: 'turn-1', threadId: 'sub-1' }])
      s.expect(Locator.attr('data-turn-subagent-go', 'toolu_1')).toHaveAttribute('data-tip', 'Open in a tab')
      s.click(Locator.attr('data-turn-subagent-go', 'toolu_1')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'sub-1' } }))
      s.expect(Locator.attr('data-turn-subagent-call', 'toolu_1')).toHaveAttribute('data-tip', 'Show the call that started it')
      s.click(Locator.attr('data-turn-subagent-call', 'toolu_1')).emitted(
        IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'toolu_1' } }),
      )
    }),
  )

  it.effect('an open running delegation stops after the person confirms; a CLI subagent and a settled one have no Stop', () =>
    Effect.gen(function* () {
      const working: TurnChild = {
        ...delegated,
        id: 'run-c',
        threadId: 'child-c',
        name: 'cherries',
        state: 'running',
        result: null,
        detail: null,
        finishedAt: null,
      }
      const s = yield* loaded([working, delegated, cli])
      const body = (id: string) => Locator.attr('id', `turn-subagent-body-${id}`)
      s.click(row('run-c'))
      s.click(row('run-a'))
      s.click(row('toolu_1'))
      s.expect(Locator.inside(body('run-a'), Locator.attr('data-part', 'stop'))).toBeAbsent()
      s.expect(Locator.inside(body('toolu_1'), Locator.attr('data-part', 'stop'))).toBeAbsent()
      s.click(Locator.inside(body('run-c'), Locator.attr('data-part', 'stop')))
      s.expectHas(AskStopTurnSubagent.make({ id: 'run-c', name: 'cherries' }))
      s.expect(Locator.inside(body('run-c'), Locator.attr('data-part', 'stop'))).toHaveAttribute('disabled')
      s.resolve(AskStopTurnSubagent, TurnSubagentsMessage.ConfirmedStop({ id: 'run-c' }))
      s.expectHas(StopTurnSubagent.make({ id: 'run-c' })).resolve(StopTurnSubagent, TurnSubagentsMessage.Stopped())
      s.subscription(
        rowsRead(1),
        TurnSubagentsMessage.Loaded({
          threadId: 'parent',
          runId: 'turn-1',
          rows: [{ ...working, state: 'failed', finishedAt: 67_000 }, delegated, cli],
          now: 67_000,
          docked: false,
          panel: 'p1',
        }),
      )
      s.expect(row('run-c')).toHaveAttribute('data-state', 'failed')
    }),
  )

  it.effect('an ended, settled turn stops ticking and is not read again', () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, cli])
      assert.deepStrictEqual([...s.subscriptions].sort(), [rowsRead(0), 'tick'].sort())
      s.subscription(
        rowsRead(0),
        TurnSubagentsMessage.Loaded({ threadId: 'parent', runId: 'turn-1', rows: [delegated], now: 68_000, docked: false, panel: 'p1' }),
      )
      assert.notInclude([...s.subscriptions], 'tick')
      assert.strictEqual(s.pending.length, 0)
    }),
  )

  it.effect('the whole row is the target: a press on its chevron opens it like a press anywhere on it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([delegated, cli])
      s.expect(Locator.inside(row('run-a'), Locator.attr('data-part', 'chevron'))).toHaveAttribute('aria-hidden', 'true')
      s.click(part('run-a', 'chevron'))
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'true')
      s.click(part('run-a', 'name'))
      s.expect(row('run-a')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('an open failed delegation retries at once beside Open thread; one that cannot says why, with no dead button', () =>
    Effect.gen(function* () {
      const cancelled: TurnChild = {
        ...crashed,
        id: 'run-x',
        threadId: 'child-x',
        name: 'plums',
        retryBlockedBy: 'A cancelled run cannot be retried: ask the agent of this thread to delegate the task again.',
      }
      const s = yield* loaded([delegated, crashed, cancelled])
      const body = (id: string) => Locator.attr('id', `turn-subagent-body-${id}`)
      s.click(row('run-a'))
      s.click(row('run-b'))
      s.click(row('run-x'))
      s.expect(Locator.inside(body('run-a'), Locator.attr('data-part', 'retry'))).toBeAbsent()
      s.expect(Locator.inside(body('run-b'), Locator.attr('data-part', 'retry'))).toHaveText('Retry')
      s.expect(Locator.inside(body('run-b'), Locator.attr('data-part', 'retry-reason'))).toBeAbsent()
      s.expect(Locator.inside(body('run-x'), Locator.attr('data-part', 'retry'))).toBeAbsent()
      s.expect(Locator.inside(body('run-x'), Locator.attr('data-part', 'retry-reason'))).toHaveText(
        'A cancelled run cannot be retried: ask the agent of this thread to delegate the task again.',
      )
      s.click(Locator.inside(body('run-b'), Locator.attr('data-part', 'retry')))
      s.expectHas(RetryTurnSubagent.make({ id: 'run-b' }))
      s.expect(Locator.inside(body('run-b'), Locator.attr('data-part', 'retry'))).toHaveText('Retrying…')
      s.resolve(RetryTurnSubagent, TurnSubagentsMessage.Retried({ id: 'run-b' }))
      s.subscription(
        rowsRead(1),
        TurnSubagentsMessage.Loaded({
          threadId: 'parent',
          runId: 'turn-1',
          rows: [delegated, { ...crashed, state: 'running', result: null, detail: null, finishedAt: null }, cancelled],
          now: 67_000,
          docked: false,
          panel: 'p1',
        }),
      )
      s.expect(row('run-b')).toHaveAttribute('data-state', 'running')
      s.expect(Locator.inside(body('run-b'), Locator.attr('data-part', 'retry'))).toBeAbsent()
    }),
  )

  // Owner 2026-12-12: a failed Claude Code subagent's card was a lone disabled Retry and a note; it now reads what it was
  // asked, its steps and why it failed, and offers what works: its call, and its failure details to hand back.
  it.effect('an open failed CLI subagent reads Asked, Steps and Why it failed, and offers Copy failure details, never a dead Retry', () =>
    Effect.gen(function* () {
      const cli: TurnChild = {
        ...base,
        source: 'cli',
        id: 'toolu_9',
        name: 'Explore',
        task: 'Find every caller of the quota probe',
        state: 'failed',
        result: 'Failed · rg is not installed',
        detail: 'rg is not installed on this machine',
        finishedAt: 9_000,
        steps: [{ kind: 'tool', text: 'Bash · rg probe', state: 'failed', at: 2_000 }],
        threadId: null,
        callId: 'toolu_9',
        retryBlockedBy: 'Claude Code ran this subagent inside its turn: ask the turn again to retry it.',
      }
      const s = yield* loaded([cli])
      const body = Locator.attr('id', 'turn-subagent-body-toolu_9')
      s.click(row('toolu_9'))
      s.expect(Locator.inside(body, Locator.attr('data-part', 'retry'))).toBeAbsent()
      s.expect(Locator.inside(body, Locator.attr('data-part', 'retry-reason'))).toBeAbsent()
      s.expect(Locator.inside(body, Locator.attr('data-part', 'detail'))).toHaveText('rg is not installed on this machine')
      s.expect(Locator.inside(body, Locator.text('Why it failed'))).toHaveText('Why it failed')
      s.click(Locator.inside(body, Locator.attr('data-part', 'copy-failure')))
      s.expectHas(
        CopyFailure.make({
          text: 'Subagent: Explore\nAsked: Find every caller of the quota probe\nLast steps:\n- Bash · rg probe\nFailed: rg is not installed on this machine',
        }),
      )
      s.resolve(CopyFailure, TurnSubagentsMessage.Copied({ ok: true }))
    }),
  )

  it.effect('a refused retry says why and offers it again', () =>
    Effect.gen(function* () {
      const s = yield* loaded([crashed])
      s.click(row('run-b'))
      s.click(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-b'), Locator.attr('data-part', 'retry')))
      s.resolve(RetryTurnSubagent, TurnSubagentsMessage.RetryFailed({ id: 'run-b', message: 'The subagent could not be retried: it is running' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('The subagent could not be retried: it is running')
      s.expect(Locator.inside(Locator.attr('id', 'turn-subagent-body-run-b'), Locator.attr('data-part', 'retry'))).toHaveText('Retry')
    }),
  )

  // Owner 2026-12-17: the "N subagents · N running" row dropped once a new turn ran, while subagents an earlier
  // turn (or no turn) delegated still worked. The row lists every running one, the turn's own first, each once.
  it.effect("the thread's row adds the thread's other running subagents to the turn's own, never a settled or listed one twice", () =>
    Effect.gen(function* () {
      const earlier: TurnChild = { ...delegated, id: 'run-e', name: 'Shell polish', state: 'running', finishedAt: null, result: null, detail: null }
      const rows = TurnSubagentRows.withRunning({ turn: [cli], thread: [earlier, { ...cli }, crashed] })
      assert.deepStrictEqual(
        rows.map(each => each.id),
        ['toolu_1', 'run-e'],
      )
      const s = yield* loaded(rows)
      s.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '2 subagents · 2 running')
      const idle = yield* loaded(TurnSubagentRows.withRunning({ turn: [], thread: [earlier] }))
      idle.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '1 subagent · 1 running')
    }),
  )

  // Owner 2026-12-24: "it should just be closed if i closed it and opened if i opened it its rly that simple".
  const child = (id: string, seed: Partial<TurnChild> = {}): TurnChild => ({ ...cli, id, callId: id, name: id, ...seed })
  const done = (id: string) => child(id, { state: 'finished', result: 'done', finishedAt: 9_000 })
  const waiting = (id: string) => child(id, { waitingOn: 'Wakes in 30m' })
  const replay: ReadonlyArray<ReadonlyArray<TurnChild>> = [
    [child('a'), child('b')],
    [child('a'), waiting('b')],
    [done('a'), waiting('b'), child('c')],
    [done('a'), child('b', { state: 'failed', result: 'Failed', finishedAt: 9_000 }), child('c')],
    [done('a'), done('b'), done('c')],
    // Woken after all had succeeded, then done again.
    [done('a'), done('b'), child('c2')],
    [done('a'), done('b'), done('c2')],
  ]
  const head = Locator.attr('data-part', 'summary')

  it.effect('subagents starting, waiting, failing, ending and waking never open or close the row, nor does a reload', () =>
    Effect.gen(function* () {
      for (const presses of [0, 1, 2]) {
        const threadId = `replay-${String(presses)}`
        const { s, reads } = yield* docked({ threadId, rows: replay[0] ?? [] })
        for (let press = 0; press < presses; press++) s.click(head)
        const expanded = String(presses === 1)
        s.expect(head).toHaveAttribute('aria-expanded', expanded)
        for (const rows of replay.slice(1)) {
          reads(rows)
          s.expect(head).toHaveAttribute('aria-expanded', expanded)
        }
        for (const rows of replay) {
          for (const reload of [false, true]) {
            if (reload) StripFold.forgetPage()
            const again = yield* docked({ threadId, rows })
            again.s.expect(head).toHaveAttribute('aria-expanded', expanded)
          }
        }
      }
    }),
  )

  it.effect("the row says what it lists beside its fold, and goes once nobody works and the turn's own are gone", () =>
    Effect.gen(function* () {
      const { s, reads } = yield* docked({ threadId: 'named', rows: [child('a'), child('b'), done('c')] })
      s.expect(Locator.attr('data-banner-title', '')).toHaveText('Subagents')
      s.expect(Locator.attr('data-part', 'count')).toHaveText('2 running · 1 finished')
      s.expect(head).toHaveAttribute('aria-label', '3 subagents · 2 running · 1 finished')
      reads([])
      s.expect(head).toBeAbsent()
    }),
  )

  // The thread's one line folds the open bands only once no row is left (`StatusPlace.empty`): its own words end sooner.
  it.effect('the row stays with its heading while all it lists has finished, though the line says nothing of them', () =>
    Effect.gen(function* () {
      const { s, reads } = yield* docked({ threadId: 'all-finished', rows: [child('a'), done('b')] })
      assert.strictEqual(ThreadBands.view(subagentsBand, { running: 1, waiting: 0 })?.text, '1 subagent running')
      reads([done('a'), done('b')])
      assert.isNull(ThreadBands.view(subagentsBand, { running: 0, waiting: 0 }))
      s.expect(Locator.attr('data-banner-title', '')).toHaveText('Subagents')
      s.expect(head).toHaveAttribute('aria-label', '2 subagents · 2 finished')
    }),
  )

  it.effect("opening the thread's row leaves a finished turn's own list folded, and the other way round", () =>
    Effect.gen(function* () {
      const live = yield* docked({ threadId: 'parent', rows: [child('a')] })
      live.s.click(head)
      const footer = yield* HtmlScene.make(TurnSubagentsNoDeps, {})
      footer.expectHas(RecallTurnSubagents.make()).resolve(RecallTurnSubagents, TurnSubagentsMessage.Missed())
      footer.subscription(
        rowsRead(0),
        TurnSubagentsMessage.Loaded({ threadId: 'parent', runId: 'turn-1', rows: [done('a')], now: 66_000, docked: false, panel: 'p1' }),
      )
      footer.expect(head).toHaveAttribute('aria-expanded', 'false')
      live.s.expect(head).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect("a thread's choice holds in a new tab after a reload, and is that thread's alone", () =>
    Effect.gen(function* () {
      const first = yield* docked({ threadId: 'coordinator', rows: [child('a')] })
      first.s.click(head)
      StripFold.forgetPage()
      const tab = yield* docked({ threadId: 'coordinator', rows: [child('b')], panel: 'p7' })
      tab.s.expect(head).toHaveAttribute('aria-expanded', 'true')
      const other = yield* docked({ threadId: 'another', rows: [child('a'), crashed] })
      other.s.expect(head).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('two tabs on one thread open and close the row apart, mounted again too', () =>
    Effect.gen(function* () {
      const drawn = (panel: string) => docked({ threadId: 'shared', rows: [child('a')], panel })
      const left = yield* drawn('p1')
      const right = yield* drawn('p2')
      left.s.click(head)
      right.s.expect(head).toHaveAttribute('aria-expanded', 'false')
      const leftNext = yield* drawn('p1')
      const rightNext = yield* drawn('p2')
      leftNext.s.expect(head).toHaveAttribute('aria-expanded', 'true')
      rightNext.s.expect(head).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  // A delegation's row takes its child's newest run as its id, so the id a person opened is gone after a wake.
  const awake = (id: string): TurnChild => ({ ...delegated, id, startedAt: 10_000, state: 'running', result: null, detail: null, finishedAt: null })

  it.effect('an opened row stays open when its subagent is woken, and closes on a press', () =>
    Effect.gen(function* () {
      const { s, reads } = yield* docked({ threadId: 'woken', rows: [awake('run-a'), crashed] })
      s.click(head)
      s.click(row('run-a'))
      reads([awake('run-a2'), crashed])
      s.expect(row('run-a2')).toHaveAttribute('aria-expanded', 'true')
      s.expect(row('run-b')).toHaveAttribute('aria-expanded', 'false')
      s.click(row('run-a2'))
      reads([awake('run-a3'), crashed])
      s.expect(row('run-a3')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('an opened subagent stays open where its row is mounted again, in its own tab', () =>
    Effect.gen(function* () {
      const drawn = (panel: string, id: string) => docked({ threadId: 'kept-rows', rows: [awake(id), crashed], panel })
      const live = yield* drawn('p1', 'run-a')
      live.s.click(head)
      live.s.click(row('run-a'))
      const next = yield* drawn('p1', 'run-a2')
      next.s.expect(row('run-a2')).toHaveAttribute('aria-expanded', 'true')
      const beside = yield* drawn('p2', 'run-a2')
      // Another tab starts with the list as the thread's last press left it, and with its own rows.
      beside.s.expect(head).toHaveAttribute('aria-expanded', 'true')
      beside.s.expect(row('run-a2')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('a subagent woken between the two reads of the row is listed once', () =>
    Effect.sync(() => {
      const rows = TurnSubagentRows.withRunning({ turn: [delegated], thread: [awake('run-a2')] })
      assert.deepStrictEqual(
        rows.map(each => each.id),
        ['run-a2'],
      )
    }),
  )

  it.effect('a woken subagent that keeps its first run is listed as running, not as the turn last read it', () =>
    Effect.sync(() => {
      const again = awake('run-a')
      const rows = TurnSubagentRows.withRunning({ turn: [{ ...again, state: 'finished', finishedAt: again.startedAt + 1_000 }], thread: [again] })
      assert.deepStrictEqual(
        rows.map(each => [each.id, each.state]),
        [['run-a', 'running']],
      )
    }),
  )

  // plans/work/subagents-all-runtimes.md S5: dshfiles' SubagentHeaderLineage, a subagent's own subagents one level in.
  const outer: TurnChild = {
    ...cli,
    id: 'toolu_o',
    callId: 'toolu_o',
    name: 'outer',
    task: 'Start inner',
    state: 'finished',
    result: 'inner',
    finishedAt: 9_000,
  }
  const inner: TurnChild = {
    ...cli,
    id: 'toolu_i',
    callId: 'toolu_i',
    name: 'inner',
    task: 'Run echo inner',
    state: 'finished',
    result: 'inner',
    finishedAt: 8_000,
    parent: 'toolu_o',
    depth: 1,
  }

  it.effect("a subagent's own subagents fold under its row, one level in; the header counts the turn's own only", () =>
    Effect.gen(function* () {
      const s = yield* loaded([outer, inner, crashed])
      s.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '2 subagents · 1 failed · 1 finished')
      s.expect(Locator.attr('data-part', 'count')).toHaveText('2 subagents')
      s.expect(row('toolu_o')).toHaveAttribute('data-depth', '0')
      s.expect(part('toolu_o', 'nested')).toHaveText('1 subagent')
      s.expect(part('toolu_o', 'chevron')).toHaveAttribute('data-tone', false)
      // Folded by default: the nested row waits for its parent to open.
      s.expect(row('toolu_i')).toBeAbsent()
      s.expect(part('run-b', 'nested')).toBeAbsent()
      s.click(row('toolu_o'))
      s.expect(row('toolu_i')).toHaveAttribute('data-depth', '1')
      s.expect(part('toolu_i', 'outcome')).toHaveText('inner')
      // Under its parent in the parent's group, never a group of its own.
      s.expect(Locator.attr('data-part', 'group')).toHaveCount(2)
      s.expect(Locator.attr('id', 'turn-subagents-toolu_o')).toHaveText(/^Failed 1\s*pears.*Finished 1\s*outer.*inner/su)
      // Right under its parent (GitHub's sub-issues): the parent's own detail comes after its children.
      s.expect(Locator.attr('id', 'turn-subagents-toolu_o')).toHaveText(/Start inner$/u)
      s.click(row('toolu_o'))
      s.expect(row('toolu_i')).toBeAbsent()
    }),
  )

  it.effect("a nested failure marks each ancestor's chevron in the danger tone and leaves their own state alone", () =>
    Effect.gen(function* () {
      const deepest: TurnChild = {
        ...inner,
        id: 'toolu_d',
        callId: 'toolu_d',
        name: 'deepest',
        parent: 'toolu_i',
        depth: 2,
        state: 'failed',
        result: 'Failed · boom',
      }
      const s = yield* loaded([outer, inner, deepest, delegated])
      s.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '2 subagents · 2 finished')
      s.expect(row('toolu_o')).toHaveAttribute('data-state', 'finished')
      s.expect(part('toolu_o', 'chevron')).toHaveAttribute('data-tone', 'danger')
      s.expect(part('run-a', 'chevron')).toHaveAttribute('data-tone', false)
      // A list holding a nested failure stays open, so the marked chevron is in view.
      s.expect(row('toolu_o')).toExist()
      s.click(row('toolu_o'))
      s.expect(part('toolu_i', 'chevron')).toHaveAttribute('data-tone', 'danger')
      s.expect(part('toolu_i', 'nested')).toHaveText('1 subagent')
      s.expect(row('toolu_d')).toBeAbsent()
      s.click(row('toolu_i'))
      s.expect(row('toolu_d')).toHaveAttribute('data-depth', '2')
      s.expect(row('toolu_d')).toHaveAttribute('data-state', 'failed')
      // Folding the top row hides every descendant, opened or not.
      s.click(row('toolu_o'))
      s.expect(row('toolu_i')).toBeAbsent()
      s.expect(row('toolu_d')).toBeAbsent()
    }),
  )

  // Owner 2026-12-20: a gone row stayed red with "Its run is gone: delegate the task again" after the same task was
  // delegated again and completed.
  it.effect('a failed delegation that was delegated again links its redo and is counted as redone, not failed', () =>
    Effect.gen(function* () {
      const gone: TurnChild = {
        ...crashed,
        id: 'run-g',
        name: 'apples',
        result: 'Failed',
        detail: null,
        retryBlockedBy: 'It never started, or its record was removed: ask the agent of this thread to delegate the task again.',
        redoneBy: { id: 'run-a', threadId: 'child-a' },
      }
      const s = yield* loaded([gone, delegated, crashed])
      s.expect(Locator.attr('data-part', 'summary')).toHaveAttribute('aria-label', '3 subagents · 1 failed · 1 finished · 1 redone')
      s.expect(row('run-g')).toHaveAttribute('data-state', 'redone')
      s.expect(part('run-g', 'outcome')).toHaveText('Redone')
      s.expect(Locator.attr('id', 'turn-subagents-run-g')).toHaveText(/^Failed 1\s*pears.*Finished 1\s*apples.*Redone 1\s*apples/su)
      s.click(Locator.attr('data-turn-subagent-redo', 'run-g')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }))
      s.click(row('run-g'))
      const body = Locator.attr('id', 'turn-subagent-body-run-g')
      s.expect(Locator.inside(body, Locator.attr('data-part', 'retry-reason'))).toBeAbsent()
      s.click(Locator.inside(body, Locator.attr('data-part', 'redo'))).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }))
    }),
  )

  it.effect('a finished turn that started none draws nothing and does not tick', () =>
    Effect.gen(function* () {
      const s = yield* loaded([])
      s.expect(Locator.attr('data-turn-subagents', '0')).toHaveAttribute('hidden', '')
      s.expect(Locator.attr('data-part', 'summary')).toBeAbsent()
      assert.deepStrictEqual([...s.subscriptions], [rowsRead(0)])
    }),
  )
})
