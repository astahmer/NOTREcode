// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { RunInspection, TraceDetail, TraceSpan, TraceSummary } from '../src/traces-schemas.ts'
import { Effect } from 'effect'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { InspectRun, LoadTraces, OpenTrace, TracesEvents, TracesMessage, TracesNoDeps, tracesUrl } from '../src/ui/traces.ts'

const summary = {
  traceId: 'tr-1',
  name: 'op runs.start',
  operationId: 'runs.start',
  startedAt: 0,
  durationMs: 12,
  spans: 2,
  errors: 0,
  correlationId: null,
  thread: null,
  runId: 'run-1',
  planIdentity: null,
} satisfies typeof TraceSummary.Type

const span = (spanId: string, name: string, depth: number, offsetMs: number): typeof TraceSpan.Type => ({
  spanId,
  parentSpanId: null,
  name,
  status: 'ok',
  startedAt: offsetMs,
  offsetMs,
  durationMs: 5,
  depth,
  indent: '',
  attributes: {},
})

const detail = { ...summary, tree: [span('s1', 'op models.invoke', 0, 0), span('s2', 'op usage.record', 1, 6)] } satisfies typeof TraceDetail.Type

const inspection = {
  run: { runId: 'run-1', kind: 'agent.turn', state: 'completed', reason: null, threadId: null, createdAt: 0, updatedAt: 1, planIdentity: null },
  duration: '12ms',
  timeline: [],
  traces: [],
  decisions: [],
  usage: null,
  model: null,
  modelChanges: [],
  missing: [],
} satisfies typeof RunInspection.Type

const startThread = HtmlLocator.role('button', { name: 'Start a thread' })

describe('Traces on Effect UI', () => {
  it.effect('scene: with no stored trace it offers Start a thread, which runs the page’s thread.new', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
        .expect(Locator.text('No stored traces yet: run something.'))
        .toExist()
        .click(startThread)
        .emitted(TracesEvents.RunCommand({ command: 'thread.new', input: {} }))
    }),
  )

  it.effect('scene: a trace row opens its waterfall, and Back reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary] }))
        .expect(Locator.attr('data-run', 'run-1'))
        .toExist()
        .click(Locator.attr('data-trace', 'tr-1'))
        .expectExact(tracesUrl.save({ trace: 'tr-1' }, 'push'), OpenTrace.make({ traceId: 'tr-1' }))
        .resolve(tracesUrl.writing, undefined)
        .resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace: detail }))
        .expect(Locator.text('op models.invoke'))
        .toExist()
        .expect(startThread)
        .toBeAbsent()
        .click(Locator.attr('id', 'trace-back'))
        .resolve(tracesUrl.writing, undefined)
        .expectExact(LoadTraces)
        .resolve(LoadTraces, TracesMessage.Loaded({ traces: [] }))
        .expect(Locator.attr('id', 'traces-list'))
        .toBeAbsent()
    }),
  )

  it.effect('story: a run picked from the list inspects that run, and a failed read shows why as an alert', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary] }))
        .send(TracesMessage.ChoseRun({ runId: 'run-1' }))
        .expectExact(InspectRun.make({ runId: 'run-1' }))
        .resolve(InspectRun, TracesMessage.ReceivedInspection({ inspection }))
      assert.strictEqual(s.model.inspection?.run.state, 'completed')
      s.send(TracesMessage.Refresh()).expectExact(LoadTraces)
      s.resolve(LoadTraces, TracesMessage.Failed({ message: 'Disconnected: retry' }))
      assert.strictEqual(s.model.error, 'Disconnected: retry')
    }),
  )

  /**
   * Owner round 35 (image 20): the list was raw "op x" lines under a bare Run id field, its filters below it. Like
   * dshfiles' trace list, Honeycomb and Jaeger it is a table: kind and name, a duration bar against the slowest trace,
   * spans and failures, with the filters and a run picker above it, and a By operation view that groups repeats.
   */
  it.effect('scene: the list is a table of kind and name, a duration bar against the slowest, spans and failures; no raw run id field (r35-img20)', () =>
    Effect.gen(function* () {
      const slow = { ...summary, traceId: 'tr-2', name: 'policies check', operationId: null, durationMs: 1270, spans: 38, errors: 1, runId: null }
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary, slow] }))
        .expect(Locator.attr('id', 'inspect-run'))
        .toBeAbsent()
        .expect(Locator.attr('data-trace-kind', 'tr-1'))
        .toHaveText('op')
        .expect(Locator.attr('data-trace-name', 'tr-1'))
        .toHaveText('runs.start')
        .expect(Locator.attr('data-trace-kind', 'tr-2'))
        .toHaveText('policies')
        .expect(Locator.attr('data-trace-bar', 'tr-2'))
        .toHaveAttribute('style', /width: ?100%/)
        .expect(Locator.attr('data-trace-errors', 'tr-2'))
        .toHaveText('1')
        .expect(Locator.attr('data-trace-duration', 'tr-2'))
        .toHaveText('1.27 s')
        // A run is picked from the runs the list holds, never typed.
        .childEmit(SelectField, 'traces-run', SelectFieldEvents.Changed({ value: 'run-1' }))
        .expectExact(InspectRun.make({ runId: 'run-1' }))
        .resolve(InspectRun, TracesMessage.ReceivedInspection({ inspection }))
        .expect(Locator.attr('id', 'run-inspection'))
        .toExist()
    }),
  )

  it.effect('scene: By operation groups repeats with their count, typical and slowest duration; a group narrows the list to it', () =>
    Effect.gen(function* () {
      const again = { ...summary, traceId: 'tr-3', durationMs: 30, errors: 1 }
      const other = { ...summary, traceId: 'tr-4', name: 'op threads.list', operationId: 'threads.list', durationMs: 4, runId: null }
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary, again, other] }))
        .click(Locator.attr('data-traces-group', 'operations'))
        .expectExact(tracesUrl.save({ group: 'operations' }))
        .resolve(tracesUrl.writing, undefined)
        .expect(Locator.attr('data-trace-group', 'runs.start'))
        .toHaveText('2 tracesopruns.start12 ms / 30 ms1')
        .click(Locator.attr('data-trace-group', 'runs.start'))
        .expectExact(tracesUrl.save({ op: 'runs.start', group: 'traces' }))
        .resolve(tracesUrl.writing, undefined)
        .expect(Locator.attr('data-trace', 'tr-4'))
        .toBeAbsent()
        .expect(Locator.attr('data-trace', 'tr-3'))
        .toExist()
    }),
  )

  it.effect('scene: an opened trace of a run inspects that run in one click', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary] }))
        .click(Locator.attr('data-trace', 'tr-1'))
        .expectExact(tracesUrl.save({ trace: 'tr-1' }, 'push'), OpenTrace.make({ traceId: 'tr-1' }))
        .resolve(tracesUrl.writing, undefined)
        .resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace: detail }))
        .click(Locator.attr('id', 'trace-inspect-run'))
        .expectExact(InspectRun.make({ runId: 'run-1' }))
        .resolve(InspectRun, TracesMessage.ReceivedInspection({ inspection }))
    }),
  )
})
