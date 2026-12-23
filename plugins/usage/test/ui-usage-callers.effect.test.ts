// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultFilters, type OperationRow } from '../src/ui/usage-model.ts'
import { LoadTools, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'

/**
 * The Tools table's Callers (owner 2026-12-19): "human 75,083 · agent 18,540 · …" wrapped each row onto two or three
 * lines. Like Grafana's and PostHog's breakdowns, it is one aligned column per caller kind, busiest over the table first,
 * each cell the kind's glyph (named by its tip and label) and its count, blank where that kind never called.
 */

const operation = (operationId: string, callers: Readonly<Record<string, number>>) => ({
  operationId,
  plugin: 'threads',
  calls: Object.values(callers).reduce((total, calls) => total + calls, 0),
  failures: 0,
  callers,
  p50Ms: 1,
  p95Ms: 2,
})

const tools = (operations: ReadonlyArray<OperationRow>) =>
  Effect.gen(function* () {
    globalThis.history.replaceState(null, '', '/?p.usage.tab=tools')
    const s = yield* HtmlScene.make(UsageNoDeps, {})
    s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
      .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      .resolve(LoadTools, UsageMessage.LoadedTools({ key: UsageUrl.toolsKey(defaultFilters), operations }))

    return s
  })

const cellsOf = (s: { all: (locator: Locator.Locator) => ReadonlyArray<Locator.Node> }, operationId: string) =>
  s
    .all(Locator.attr('data-part', 'usage-tool'))
    .filter(row => Locator.textOf(row).startsWith(operationId))
    .flatMap(row => Locator.all(row, Locator.attr('data-caller')))
    .map(cell => [cell.attrs?.['data-caller'], Locator.textOf(cell)])

describe('the Tools table callers', () => {
  it.effect('splits callers into one column per kind, busiest over the table first, a glyph and a count each', () =>
    Effect.gen(function* () {
      const s = yield* tools([operation('chat.invoke', { human: 75_083, agent: 18_540 }), operation('threads.list', { agent: 9, automation: 6_425 })])
      s.expect(Locator.attr('scope', 'colgroup')).toHaveText('Callers')
      s.expect(Locator.attr('scope', 'colgroup')).toHaveAttribute('colspan', '3')
      assert.deepStrictEqual(cellsOf(s, 'chat.invoke'), [
        ['human', '75,083'],
        ['agent', '18,540'],
        ['automation', ''],
      ])
      assert.deepStrictEqual(cellsOf(s, 'threads.list'), [
        ['human', ''],
        ['agent', '9'],
        ['automation', '6,425'],
      ])
      const glyphs = s.all(Locator.inside(Locator.attr('data-caller', 'human'), Locator.attr('role', 'img')))
      assert.deepStrictEqual(
        glyphs.map(glyph => glyph.attrs?.['aria-label']),
        ['human'],
      )
      s.expect(Locator.inside(Locator.attr('data-caller', 'automation'), Locator.attr('data-tip', 'automation'))).toExist()
    }),
  )

  it.effect('a legend says who each caller kind the table shows is', () =>
    Effect.gen(function* () {
      const s = yield* tools([operation('chat.invoke', { human: 3, agent: 2, service: 1 })])
      const legend = s.all(Locator.attr('data-caller-legend')).map(item => [item.attrs?.['data-caller-legend'], Locator.textOf(item), item.attrs?.['data-tip']])
      assert.deepStrictEqual(legend, [
        ['human', 'human', 'A person, on the web page, the CLI or the TUI'],
        ['agent', 'agent', 'An agent’s turn: its tools, and the CLI calls its shell makes'],
        ['service', 'service', 'A plugin’s own background work: timers, housekeeping, notices'],
      ])
    }),
  )

  // Planted fault: drop `channels`/`topCallers` from the decoded row and the tip is gone.
  it.effect('the name of an operation says through which channels it was called and who called it from which work', () =>
    Effect.gen(function* () {
      const s = yield* tools([
        {
          ...operation('messages.list', { human: 1_200 }),
          channels: { web: 1_100, cli: 100 },
          topCallers: [
            { caller: 'ana', via: null, calls: 1_160 },
            { caller: 'ana', via: 'op runs.start', calls: 40 },
          ],
        },
        operation('runs.start', { human: 1 }),
      ])
      const tips = s
        .all(Locator.attr('data-part', 'usage-tool'))
        .flatMap(row => Locator.all(row, Locator.attr('data-tip')))
        .flatMap(node => (Locator.textOf(node) === 'messages.list' ? [node.attrs?.['data-tip']] : []))
      assert.deepStrictEqual(tips, ['Through web 1,100, cli 100 · Called by ana 1,160, ana via op runs.start 40'])
    }),
  )

  it.effect('an operation table nobody called draws one quiet dash per row', () =>
    Effect.gen(function* () {
      const s = yield* tools([operation('runs.start', {})])
      s.expect(Locator.attr('scope', 'colgroup')).toHaveAttribute('colspan', '1')
      s.expect(Locator.attr('data-caller')).toBeAbsent()
    }),
  )
})
