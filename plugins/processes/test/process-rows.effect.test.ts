import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { processRowsItem } from '../src/ui-metadata.ts'
import { LoadLogs, LoadProcesses, ProcessesMessage, ProcessesNoDeps, Stop } from '../src/ui/processes.ts'
import processRowsIsland, {
  LoadProcessRows,
  ProcessRows,
  ProcessRowsMessage,
  ProcessRowsNoDeps,
  RestartSupervisor,
  StopProcessRow,
} from '../src/ui/process-rows.ts'

/**
 * DSH's process rows in the stack above the composer (owner round 6, r6-img4/5), the processes plugin's slot item: one
 * card per process the thread started that still runs. Folded, the command and a duration that grows; unfolded, the
 * output it follows, "Started by this thread", Open in Processes and Stop, which runs `processes.stop`.
 */

const row = (name: string) => Locator.attr('data-process-row', name)
const part = (name: string, value: string) => Locator.inside(row(name), Locator.attr('data-process-row-part', value))
const action = (name: string, value: string) => Locator.inside(row(name), Locator.attr('data-process-row-action', value))
const command = 'cd /Users/me/project && python3 - <<EOF p="plans/work/web-thread-ux.md"'

const loaded = Effect.gen(function* () {
  const s = yield* HtmlScene.make(ProcessRowsNoDeps, {})

  s.expectHas(LoadProcessRows.make()).resolve(
    LoadProcessRows,
    ProcessRowsMessage.Loaded({ threadId: 't1', rows: [{ name: 'plan-edit', command, startedAt: 1_000 }], now: 61_000 }),
  )
  return s
})

describe('the process rows of the composer stack', () => {
  it.effect('its slot item sits in the dock right under the Working row, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(processRowsItem, {
        _tag: 'SlotItem',
        plugin: 'processes',
        slot: 'thread.composer.dock',
        id: 'processes.rows',
        rank: 110,
        folds: true,
        title: 'Processes',
        source: { _tag: 'Island', module: '@notrecode/processes/ui/process-rows' },
      })
      assert.strictEqual(processRowsIsland.component, ProcessRows)
      assert.strictEqual(processRowsIsland.events, IslandEvents)
    }),
  )

  it.effect('folded: Working, the command line and a duration that grows each tick', () =>
    Effect.gen(function* () {
      const s = yield* loaded
      s.expect(part('plan-edit', 'command')).toHaveText(command)
      // Cut to one line, the command reads whole: the page's tip while it is cut, a tap or a keyboard's focus unfolds it.
      s.expect(part('plan-edit', 'command')).toHaveAttribute('data-tip', command)
      s.expect(part('plan-edit', 'command')).toHaveAttribute('data-tip-when', 'cut')
      s.expect(part('plan-edit', 'command')).toHaveAttribute('tabindex', '0')
      s.expect(row('plan-edit')).toHaveText(/Working/u)
      s.expect(part('plan-edit', 'duration')).toHaveText('1m 00s')
      assert.includeMembers([...s.subscriptions], [Subscription.keyOf('thread', 't1'), 'tick', 'poll'])
      s.subscription('tick', ProcessRowsMessage.Ticked({ now: 66_000 }))
      s.expect(part('plan-edit', 'duration')).toHaveText('1m 05s')
      s.expect(part('plan-edit', 'output')).toBeAbsent()
      // Open in Processes opens the panel on this process.
      s.click(action('plan-edit', 'open')).emitted(IslandEvents.OpenPanel({ kind: 'processes', params: { process: 'plan-edit' } }))
      // The poll reads the list again.
      s.subscription('poll', ProcessRowsMessage.Refresh())
        .expectHas(LoadProcessRows.make())
        .resolve(LoadProcessRows, ProcessRowsMessage.Loaded({ threadId: 't1', rows: [{ name: 'plan-edit', command, startedAt: 1_000 }], now: 67_000 }))
      s.expect(part('plan-edit', 'duration')).toHaveText('1m 06s')
    }),
  )

  it.effect('unfolded: the output it follows, Started by this thread, and Stop runs processes.stop', () =>
    Effect.gen(function* () {
      const s = yield* loaded
      s.click(action('plan-edit', 'toggle'))
      s.expect(action('plan-edit', 'toggle')).toHaveAttribute('aria-expanded', 'true')
      const output = Subscription.keyOf('output', 'plan-edit')
      assert.include([...s.subscriptions], output)
      s.subscription(output, ProcessRowsMessage.Output({ name: 'plan-edit', text: '0\nParent commit (@-)\n', replace: true }))
      s.subscription(output, ProcessRowsMessage.Output({ name: 'plan-edit', text: 'VERDICT PUSHED\n', replace: false }))
      s.expect(part('plan-edit', 'output')).toHaveText(/^0\s+Parent commit \(@-\)\s+VERDICT PUSHED\s*$/u)
      // A long log keeps its last lines only: the Processes panel has the whole of it.
      s.subscription(
        output,
        ProcessRowsMessage.Output({ name: 'plan-edit', text: Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n'), replace: true }),
      )
      s.expect(part('plan-edit', 'output')).toHaveText(/^line 11\s+line 12[\s\S]*line 19$/u)
      s.expect(row('plan-edit')).toHaveText(/Started by this thread/u)
      s.click(action('plan-edit', 'open-foot')).emitted(IslandEvents.OpenPanel({ kind: 'processes', params: { process: 'plan-edit' } }))

      s.click(action('plan-edit', 'stop')).expectHas(StopProcessRow.make({ name: 'plan-edit' }))
      s.expect(action('plan-edit', 'stop')).toHaveAttribute('disabled')
      s.resolve(StopProcessRow, ProcessRowsMessage.Stopped({ name: 'plan-edit' }))
        .expectHas(LoadProcessRows.make())
        .resolve(LoadProcessRows, ProcessRowsMessage.Loaded({ threadId: 't1', rows: [], now: 70_000 }))
      s.expect(row('plan-edit')).toBeAbsent()
      s.expect(Locator.attr('data-process-rows', '0')).toHaveAttribute('data-empty', 'true')
      // Nothing running: no clock and no poll, only the thread's own messages to wake it.
      assert.deepStrictEqual([...s.subscriptions], [Subscription.keyOf('thread', 't1')])
    }),
  )

  it.effect('a refused stop says why and the row stays', () =>
    Effect.gen(function* () {
      const s = yield* loaded
      s.click(action('plan-edit', 'toggle')).click(action('plan-edit', 'stop'))
      s.resolve(StopProcessRow, ProcessRowsMessage.Failed({ message: 'plan-edit could not be stopped: the supervisor did not answer' }))
      s.expect(Locator.attr('data-process-rows-error')).toHaveText(/could not be stopped/u)
      // The row is pressable again: a second Stop runs the operation again.
      s.click(action('plan-edit', 'stop')).expectHas(StopProcessRow.make({ name: 'plan-edit' }))
      s.resolve(StopProcessRow, ProcessRowsMessage.Stopped({ name: 'plan-edit' }))
        .expectHas(LoadProcessRows.make())
        .resolve(LoadProcessRows, ProcessRowsMessage.Loaded({ threadId: 't1', rows: [], now: 70_000 }))
    }),
  )

  it.effect('Open in Processes lands on that process: the panel opens its output once, and a later read leaves it be', () =>
    Effect.gen(function* () {
      const process = {
        name: 'plan-edit',
        command,
        cwd: '/tmp',
        thread: 't1',
        env: {},
        ports: {},
        restart: { policy: 'never' as const, maxRestarts: 3 },
        status: 'running' as const,
        pid: 42,
        exitCode: null,
        restarts: 0,
        startedAt: 1_000,
        updatedAt: 1_000,
        log: '/tmp/plan-edit.log',
        note: null,
        terminal: false,
      }
      const s = yield* HtmlScene.make(ProcessesNoDeps, {})
      s.resolve(LoadProcesses, ProcessesMessage.Loaded({ rows: [process], focus: 'plan-edit' })).expectHas(LoadLogs.make({ name: 'plan-edit' }))
      s.resolve(LoadLogs, ProcessesMessage.LoadedLogs({ name: 'plan-edit', text: 'VERDICT PUSHED', cursor: 14, truncated: false }))
      s.expect(Locator.attr('data-logs', 'plan-edit')).toHaveText('VERDICT PUSHED')
      s.click(Locator.attr('data-action', 'close-logs'))
      s.click(Locator.inside(Locator.attr('data-process', 'plan-edit'), Locator.attr('data-process-action', 'stop')))
        .resolve(Stop, ProcessesMessage.Stopped({ name: 'plan-edit' }))
        .resolve(LoadProcesses, ProcessesMessage.Loaded({ rows: [process], focus: 'plan-edit' }))
      s.expect(Locator.attr('data-logs', 'plan-edit')).toBeAbsent()
    }),
  )
  // notre-live: an older build's supervisor still ran processes, and the rows said only "Run `notre processes shutdown`".
  it.effect("an older build's busy supervisor offers Restart supervisor, which runs processes.shutdown and reads again", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProcessRowsNoDeps, {})
      const restart = Locator.attr('data-process-rows-action', 'restart-supervisor')
      s.expectHas(LoadProcessRows.make()).resolve(
        LoadProcessRows,
        ProcessRowsMessage.Outdated({ message: 'a supervisor from an older notrecode build runs 1 process' }),
      )
      s.expect(Locator.attr('data-process-rows-error', '')).toHaveText(/older notrecode build/u)
      s.click(restart).expectHas(RestartSupervisor.make())
      s.expect(restart).toHaveText('Restarting supervisor…')
      s.resolve(RestartSupervisor, ProcessRowsMessage.Refresh())
        .expectHas(LoadProcessRows.make())
        .resolve(LoadProcessRows, ProcessRowsMessage.Loaded({ threadId: 't1', rows: [], now: 0 }))
      s.expect(restart).toBeAbsent()
      s.expect(Locator.attr('data-process-rows-error', '')).toBeAbsent()
    }),
  )
})
