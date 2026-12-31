import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { IslandEvents } from '@notrecode/web-plugin'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { runsList, type RunSummary, runsPlugin } from '../src/index.ts'
import { runsPanel } from '../src/ui-metadata.ts'
import runsIsland, { LoadRunTrace, LoadRuns, Runs, RunsEvents, RunsMessage, RunsNoDeps, runsUrl } from '../src/ui/runs.ts'

/**
 * The Runs panel (`plans/work/plugin-ui.md` chunk G): the runs `runs.list` holds, newest first, each with its state,
 * its thread and how long it took, and the trace icon opening that run's stored trace in Settings › Traces through the island's
 * one upward event — the run is inspected in the view that owns spans, instead of by typing an id again.
 */

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'runs-ui.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** One row as `runs.list` returns it: the fixtures only vary what the panel draws. */
const run = (runId: string, over: Partial<RunSummary> = {}): RunSummary => ({
  runId,
  kind: 'agent',
  threadId: 'thread-abc',
  state: 'completed',
  reason: null,
  pendingApproval: null,
  pendingWait: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_002_400,
  ...over,
})

/** The moment every scene reads its ages against: a minute after the fixtures' runs last moved. */
const now = 1_700_000_062_400

/**
 * The trace lookup one row starts: its id, and the thread and lifetime its spans are matched by — what the lookup needs
 * when no stored span of the run carries its run id.
 */
const traceOf = (runId: string) => {
  const row = run(runId)
  return LoadRunTrace.make({ runId, threadId: row.threadId, since: row.createdAt, until: row.updatedAt })
}

const loaded = (rows: ReadonlyArray<RunSummary>, titles: ReadonlyArray<{ readonly id: string; readonly title: string }> = []) =>
  RunsMessage.Loaded({ rows: [...rows], titles: [...titles], now })

/** A panel opened on a URL that names none of its state: the read of its URL state answers the defaults. */
const opened = (url: Partial<typeof runsUrl.defaults> = {}) =>
  Effect.map(HtmlScene.make(RunsNoDeps, {}), s => s.resolve(runsUrl.reading, { ...runsUrl.defaults, ...url }))

describe('Runs on Effect UI', () => {
  it.effect('a running row opens its thread at the turn and omits the last update duration', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('live', { state: 'running' })]))
      s.click(Locator.attr('data-run-open', 'live')).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'thread-abc' } }),
        IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId: 'live' } }),
      )
      s.expect(Locator.attr('data-run-duration', 'live')).toBeAbsent()
    }),
  )
  it.effect('a run without a thread still opens its trace', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('job', { threadId: null })]))
      s.click(Locator.attr('data-run-open', 'job'))
        .resolve(LoadRunTrace, RunsMessage.OpenedTrace({ traceId: 'job-trace' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'traces', params: { trace: 'job-trace' } }))
    }),
  )
  it.effect('the entry it contributes is a PanelKind whose code is its own island module', () =>
    Effect.sync(() =>
      assert.deepStrictEqual(runsPanel, {
        _tag: 'PanelKind',
        plugin: 'runs',
        id: 'runs',
        title: 'Runs',
        category: 'work',
        description: 'Every durable run: turns, jobs and workflows.',
        icon: 'clock',
        multiple: true,
        params: ['runId'],
        actions: [{ id: 'elsewhere', title: 'Show runs elsewhere', icon: 'monitor', command: 'page.panel.open', input: { kind: 'elsewhere' }, primary: true }],
        source: { _tag: 'Island', module: '@notrecode/runs/ui/runs' },
      }),
    ),
  )

  it.effect('the module the layout loads is the component with both reads provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(runsIsland.component, Runs)
      assert.strictEqual(runsIsland.events, RunsEvents)
    }),
  )

  it.live('loads in a kernel without the layout plugin, so its panel stays an optional contribution', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin()])
      assert.deepStrictEqual(yield* kernel.invoke(runsList, {}), [])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('scene: three runs draw as three rows, each named by its thread and kind, never by its raw id', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(
        LoadRuns,
        loaded(
          [
            run('run_cccccccc'),
            run('run_aaaaaaaa', { threadId: null, kind: 'integrations.batch' }),
            run('run_bbbbbbbb', { state: 'failed', reason: 'the model failed' }),
          ],
          [{ id: 'thread-abc', title: 'Fix the flaky login test' }],
        ),
      )
        .expect(Locator.attr('data-run'))
        .toHaveCount(3)
        .expect(Locator.attr('data-run-title', 'run_cccccccc'))
        .toHaveText('Fix the flaky login test')
        // A run no thread drives is named by what it does.
        .expect(Locator.attr('data-run-title', 'run_aaaaaaaa'))
        .toHaveText('integrations.batch')
        .expect(Locator.attr('data-run', 'run_bbbbbbbb'))
        .toHaveText(/Failed[\s\S]*agent[\s\S]*bbbbbbbb[\s\S]*2\.4s/)
        .expect(Locator.attr('data-runs-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed run shows the first line of its error under its name, and running runs come first', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(
        LoadRuns,
        loaded([
          run('run_aaaaaaaa'),
          run('run_bbbbbbbb', { state: 'failed', reason: 'ProviderError: 529 overloaded\n  at retry (agent-loop.ts:88)' }),
          run('run_cccccccc', { state: 'running', updatedAt: now - 30_000 }),
        ]),
      )
        .expect(Locator.attr('data-run-reason', 'run_bbbbbbbb'))
        .toHaveText('ProviderError: 529 overloaded')
        .expect(Locator.attr('data-runs-list'))
        .toHaveText(/cccccccc[\s\S]*aaaaaaaa[\s\S]*bbbbbbbb/)
    }),
  )

  it.effect('scene: a running run nothing moved for ten minutes says it may be stuck', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(
        LoadRuns,
        loaded([run('run_aaaaaaaa', { state: 'running', updatedAt: now - 15 * 60_000 }), run('run_bbbbbbbb', { state: 'running', updatedAt: now - 60_000 })]),
      )
        .expect(Locator.attr('data-run-stuck', 'run_aaaaaaaa'))
        .toHaveText('No update for 15m')
        .expect(Locator.attr('data-run-stuck', 'run_bbbbbbbb'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Failed reads only the failed runs, in that panel alone', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('run_aaaaaaaa'), run('run_bbbbbbbb', { state: 'failed' })]))
        .click(Locator.attr('data-runs-show', 'failed'))
        .expectExact(runsUrl.save({ show: 'failed' }, 'push'), LoadRuns.make({ show: 'failed' }))
        .resolve(runsUrl.writing, undefined)
        .resolve(LoadRuns, loaded([run('run_bbbbbbbb', { state: 'failed' })]))
        .expect(Locator.attr('data-runs-show', 'failed'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-run'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: the trace icon opens that run’s trace in Settings › Traces', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('run_aaaaaaaa'), run('run_bbbbbbbb')]))
        .click(Locator.attr('data-run-trace', 'run_bbbbbbbb'))
        .expectExact(traceOf('run_bbbbbbbb'))
        .resolve(LoadRunTrace, RunsMessage.OpenedTrace({ traceId: 'trace_1' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'traces', params: { trace: 'trace_1' } }))
    }),
  )

  it.effect('scene: a run the trace store kept no span of says so, and never that tracing was off', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('run_aaaaaaaa')]))
        .click(Locator.attr('data-run-trace', 'run_aaaaaaaa'))
        .expectExact(traceOf('run_aaaaaaaa'))
        .resolve(LoadRunTrace, RunsMessage.TraceMissing({ runId: 'run_aaaaaaaa' }))
        .expect(Locator.attr('data-runs-notice'))
        .toHaveText(/The store kept no span of this run, and tracing is on[\s\S]*notre runs timeline run_aaaaaaaa/)
    }),
  )

  it.effect('scene: denied trace access shows the tracing notice', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('run_aaaaaaaa')]))
        .click(Locator.attr('data-run-trace', 'run_aaaaaaaa'))
        .resolve(
          LoadRunTrace,
          RunsMessage.TraceFailed({ message: explainError({ _tag: 'OperationDenied', reason: 'traces.list' }).text, tag: 'OperationDenied' }),
        )
        .expect(Locator.attr('data-runs-notice'))
        .toHaveText(/Tracing was off while this run ran/)
    }),
  )

  it.effect('scene: a list that failed keeps its reason and names the one step that turns the runs plugin back on', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, RunsMessage.Failed({ message: explainError({ _tag: 'ResolutionError', reason: 'runs.list' }).text, tag: 'ResolutionError' }))
        .expect(Locator.attr('data-runs-error'))
        .toHaveText(/^(?![\s\S]*⌘K › Traces to see why)[\s\S]*notre plugins enable runs/)
    }),
  )

  it.effect('scene: any other failed list keeps its reason and says Refresh tries again, never a dead end', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, RunsMessage.Failed({ message: 'OperationFailed: the store is locked', tag: 'OperationFailed' }))
        .expect(Locator.attr('data-runs-error'))
        .toHaveText(/OperationFailed: the store is locked[\s\S]*Refresh to retry/)
        .expect(Locator.attr('data-runs-notice'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a trace that failed to open keeps its reason and names the run it failed for', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadRuns, loaded([run('run_aaaaaaaa')]))
        .click(Locator.attr('data-run-trace', 'run_aaaaaaaa'))
        .expectExact(traceOf('run_aaaaaaaa'))
        .resolve(LoadRunTrace, RunsMessage.TraceFailed({ message: 'TraceStoreError: x', tag: 'TraceStoreError' }))
        .expect(Locator.attr('data-runs-error'))
        .toHaveText(/TraceStoreError: x[\s\S]*notre runs show run_aaaaaaaa/)
        .expect(Locator.attr('data-runs-notice'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own filter, so one narrows without the other moving', () =>
    Effect.gen(function* () {
      const rows = [run('run_aaaaaaaa'), run('run_bbbbbbbb', { state: 'failed' })]
      const first = yield* opened()
      const second = yield* opened()
      first
        .resolve(LoadRuns, loaded(rows))
        .expect(Locator.attr('data-run'))
        .toHaveCount(2)
        .type(Locator.attr('data-runs-filter'), 'failed')
        .resolve(runsUrl.writing, undefined)
        .expect(Locator.attr('data-run'))
        .toHaveCount(1)
        .expect(Locator.attr('data-run', 'run_aaaaaaaa'))
        .toBeAbsent()
      second
        .resolve(LoadRuns, loaded(rows))
        .type(Locator.attr('data-runs-filter'), 'run_aaaaaaaa')
        .resolve(runsUrl.writing, undefined)
        .expect(Locator.attr('data-run'))
        .toHaveCount(1)
        .expect(Locator.attr('data-run', 'run_bbbbbbbb'))
        .toBeAbsent()
      // The first panel still holds its own filter: a second instance changes nothing of it.
      first.expect(Locator.attr('data-run')).toHaveCount(1).expect(Locator.attr('data-run', 'run_bbbbbbbb')).toExist()
    }),
  )

  it.effect('scene: Live reads only the running and parked runs, in that panel alone', () =>
    Effect.gen(function* () {
      const rows = [run('run_aaaaaaaa', { state: 'running' })]
      const live = yield* opened()
      const all = yield* opened()
      live
        .expectExact(LoadRuns.make({ show: 'all' }))
        .resolve(LoadRuns, loaded([...rows, run('run_bbbbbbbb')]))
        .click(Locator.attr('data-runs-show', 'live'))
        .expectExact(runsUrl.save({ show: 'live' }, 'push'), LoadRuns.make({ show: 'live' }))
        .resolve(runsUrl.writing, undefined)
        .resolve(LoadRuns, loaded(rows))
        .expect(Locator.attr('data-runs-show', 'live'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-run'))
        .toHaveCount(1)
      all
        .resolve(LoadRuns, loaded([...rows, run('run_bbbbbbbb')]))
        .expect(Locator.attr('data-runs-show', 'all'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-run'))
        .toHaveCount(2)
    }),
  )

  it.effect('scene: a link opens the panel on its filter and Live, and typing writes the filter to this panel’s URL', () =>
    Effect.gen(function* () {
      const rows = [run('run_aaaaaaaa', { state: 'running' }), run('run_bbbbbbbb', { state: 'failed' })]
      const s = yield* HtmlScene.make(RunsNoDeps, {})
      s.resolve(runsUrl.reading, { q: 'failed', show: 'live' })
        .expectExact(LoadRuns.make({ show: 'live' }))
        .resolve(LoadRuns, loaded(rows))
        .expect(Locator.attr('data-runs-filter'))
        .toHaveValue('failed')
        .expect(Locator.attr('data-runs-show', 'live'))
        .toHaveAttribute('aria-pressed', 'true')
        .type(Locator.attr('data-runs-filter'), 'running')
        .expectExact(runsUrl.save({ q: 'running' }))
        .resolve(runsUrl.writing, undefined)
    }),
  )
})
