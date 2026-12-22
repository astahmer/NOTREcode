// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { TraceDetail, TraceSpan, TraceSummary } from '../src/traces-schemas.ts'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import { LoadTraces, OpenTrace, TracesMessage, TracesNoDeps, tracesUrl } from '../src/ui/traces.ts'

/**
 * Settings › Traces draws a stored trace as a span tree: a span with children folds them away and counts them, and the
 * slowest path is open on arrival, so the branch a person came to read is what they see first. Each panel keeps its own
 * folds (`AGENTS.md`, writing plugins rule 7). Its status and operation filters are the address bar's, so a reload and
 * Back/Forward draw the list a link names.
 */

const summary = (traceId: string, operationId: string | null, errors: number): typeof TraceSummary.Type => ({
  traceId,
  name: operationId === null ? 'op unknown' : `op ${operationId}`,
  operationId,
  startedAt: 0,
  durationMs: 12,
  spans: 2,
  errors,
  correlationId: null,
  thread: null,
  runId: null,
  planIdentity: null,
})

const span = (spanId: string, name: string, depth: number, durationMs: number): typeof TraceSpan.Type => ({
  spanId,
  parentSpanId: null,
  name,
  status: 'ok',
  startedAt: 0,
  offsetMs: 0,
  durationMs,
  depth,
  indent: ' '.repeat(depth * 2),
  attributes: {},
})

/**
 * Six levels deep with one busy slow sibling: `s1` holds `s2` (the slowest path, `s2` → `s6`) and `s7`, which holds
 * `s8`, `s9` and `s10`. The default fold is `s7`, so the path a person opens the trace to read stays open and the rest
 * is one counted row. `s5` holds only `s6`, so it stays open: folding one row would hide a call for nothing.
 */
const deepTree = [
  span('s1', 'op thread.send', 0, 400),
  span('s2', 'op runs.start', 1, 380),
  span('s3', 'op models.invoke', 2, 300),
  span('s4', 'op tools.call', 3, 200),
  span('s5', 'op tool.shell', 4, 120),
  span('s6', 'op process.spawn', 5, 90),
  span('s7', 'op usage.record', 1, 20),
  span('s8', 'op usage.sum', 2, 5),
  span('s9', 'op usage.group', 2, 4),
  span('s10', 'op usage.settle', 2, 3),
]

const deep = { ...summary('tr-deep', 'thread.send', 0), durationMs: 400, spans: deepTree.length, tree: deepTree } satisfies typeof TraceDetail.Type

const traces = [summary('tr-a', 'thread.send', 1), summary('tr-b', 'thread.send', 0), summary('tr-c', 'usage.record', 2)]

/** The span rows the tree draws, in the order it draws them: a folded span's children are not among them. */
const drawnSpans = (s: HtmlScene.Steps<typeof TracesNoDeps>) => s.current.all(Locator.attr('data-span')).length

const openDeep = (s: HtmlScene.Steps<typeof TracesNoDeps>) =>
  s
    .resolve(LoadTraces, TracesMessage.Loaded({ traces: [deep] }))
    .click(Locator.attr('data-trace', 'tr-deep'))
    .resolve(tracesUrl.writing, undefined)
    .resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace: deep }))

const openList = (s: HtmlScene.Steps<typeof TracesNoDeps>) => s.resolve(LoadTraces, TracesMessage.Loaded({ traces }))

describe('the traces span tree', () => {
  it.effect('scene: a trace arrives with every span drawn, and one control folds the branches off its slowest path', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      openDeep(s)

      // Opening a trace never hides a call on its own: all ten spans of the six-level tree are drawn.
      assert.strictEqual(drawnSpans(s), 10)
      s.expect(Locator.attr('id', 'trace-spans')).toExist()
      s.expect(Locator.attr('data-span', 's10')).toExist()
      // Counted: `s1` holds two spans, `s7` three, and a leaf draws no fold control at all.
      s.expect(Locator.attr('data-span-fold', 's1')).toHaveText('2 spans')
      s.expect(Locator.attr('data-span-fold', 's7')).toHaveText('3 spans')
      s.expect(Locator.attr('data-span-fold', 's7')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-span-fold', 's6')).toBeAbsent()
      // Each row carries its level and its offset, which is what a phone indents by.
      s.expect(Locator.attr('data-depth', '5')).toHaveAttribute('data-span', 's6')
      s.expect(Locator.attr('data-span', 's6')).toHaveAttribute('data-indent', '40')

      // One click rolls up every branch off the slowest path, leaving that path (`s1` → `s6`) in full.
      s.click(Locator.attr('id', 'trace-fold-branches'))
      assert.strictEqual(drawnSpans(s), 7)
      s.expect(Locator.attr('data-span', 's8')).toBeAbsent()
      s.expect(Locator.attr('data-span-fold', 's7')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-span', 's6')).toExist()
      s.expect(Locator.attr('id', 'trace-fold-branches')).toHaveText('Open every span')

      // Folding one span is the person's own choice, and the same control opens them all again.
      s.click(Locator.attr('data-span-fold', 's7'))
      assert.strictEqual(drawnSpans(s), 10)
      s.click(Locator.attr('data-span-fold', 's1'))
      assert.strictEqual(drawnSpans(s), 1)
      s.click(Locator.attr('data-span-fold', 's1'))
      s.click(Locator.attr('id', 'trace-fold-branches'))
      assert.strictEqual(drawnSpans(s), 7, 'the control folds them back')
    }),
  )

  it.effect('story: the folds a trace arrives with, and two panels keeping their own', () =>
    Effect.gen(function* () {
      const first = yield* Story.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      const second = yield* Story.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      const opened = (s: Story.Steps<typeof TracesNoDeps>) =>
        s
          .resolve(LoadTraces, TracesMessage.Loaded({ traces: [deep] }))
          .send(TracesMessage.Opened({ traceId: 'tr-deep' }))
          .resolve(tracesUrl.writing, undefined)
      opened(first).resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace: deep }))
      opened(second).resolve(OpenTrace, TracesMessage.ReceivedTrace({ trace: deep }))

      assert.deepStrictEqual(first.model.folded, [], 'a trace arrives with every span drawn')
      first.send(TracesMessage.ToggledFold({ spanId: 's1' }))
      assert.include(first.model.folded, 's1')
      assert.deepStrictEqual(second.model.folded, [], 'the other panel kept its own folds')
      second.send(TracesMessage.ToggledFolds())
      assert.deepStrictEqual(second.model.folded, ['s7'], 'the branches off the slowest path, and only those')
      assert.include(first.model.folded, 's1', 'the first panel did not follow')
    }),
  )

  it.effect('scene: the status and operation filters narrow the list, and a reload draws the search it wrote', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      openList(s)
      s.expect(Locator.attr('data-trace', 'tr-b')).toExist()

      s.click(Locator.attr('data-traces-status', 'error')).resolve(tracesUrl.writing, undefined)
      s.expect(Locator.attr('data-trace', 'tr-b')).toBeAbsent()
      s.expect(Locator.attr('data-trace', 'tr-a')).toExist()
      s.expect(Locator.attr('data-trace', 'tr-c')).toExist()

      s.childEmit(SelectField, 'traces-operation', SelectFieldEvents.Changed({ value: 'thread.send' })).resolve(tracesUrl.writing, undefined)
      s.expect(Locator.attr('data-trace', 'tr-c')).toBeAbsent()

      // A reload: a fresh panel on that search draws the same filtered list, not every trace.
      const reloaded = yield* HtmlScene.make(TracesNoDeps, {}).pipe(
        Effect.map(s => s.resolve(tracesUrl.reading, { trace: '', status: 'error', op: 'thread.send', group: 'traces' })),
      )
      openList(reloaded)
      reloaded.expect(Locator.attr('data-trace', 'tr-a')).toExist()
      reloaded.expect(Locator.attr('data-trace', 'tr-b')).toBeAbsent()
      reloaded.expect(Locator.attr('data-trace', 'tr-c')).toBeAbsent()
    }),
  )

  it.effect('story: the filters are the address bar` s, and Back draws the list it names again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces }))

      s.send(TracesMessage.ChoseStatus({ status: 'error' }))
        .expectExact(tracesUrl.save({ status: 'error' }))
        .resolve(tracesUrl.writing, undefined)
      s.send(TracesMessage.ChoseOperation({ operation: 'thread.send' }))
        .expectExact(tracesUrl.save({ op: 'thread.send' }))
        .resolve(tracesUrl.writing, undefined)
      assert.strictEqual(s.model.status, 'error')
      assert.strictEqual(s.model.operation, 'thread.send')

      // Back: the address bar names no filter again, and the panel follows it without another click.
      s.send(TracesMessage.OpenedByUrl(tracesUrl.defaults))
      assert.strictEqual(s.model.status, 'all')
      assert.strictEqual(s.model.operation, '')
    }),
  )

  it.effect('scene: a filter that matches nothing says so and offers one way back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TracesNoDeps, {}).pipe(Effect.map(s => s.resolve(tracesUrl.reading, tracesUrl.defaults)))
      s.resolve(LoadTraces, TracesMessage.Loaded({ traces: [summary('tr-a', 'thread.send', 0)] }))
      s.click(Locator.attr('data-traces-status', 'error')).resolve(tracesUrl.writing, undefined)
      s.expect(Locator.attr('id', 'traces-list')).toBeAbsent()
      s.expect(Locator.attr('id', 'traces-no-match')).toHaveText('No stored trace matches these filters.')
      s.click(HtmlLocator.role('button', { name: 'Clear filters' }))
        .expectExact(tracesUrl.save({ status: 'all', op: '' }))
        .resolve(tracesUrl.writing, undefined)
      s.expect(Locator.attr('id', 'traces-list')).toExist()
    }),
  )
})
