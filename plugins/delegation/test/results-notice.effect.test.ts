import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Option } from 'effect'
import type { DelegationResults } from '../src/contracts.ts'
import { resultsNoticeItem } from '../src/ui-metadata.ts'
import resultsNoticeIsland, {
  ReadResults,
  reportsFromParams,
  reportsFromParts,
  ResultsNotice,
  ResultsNoticeMessage,
  ResultsNoticeNoDeps,
} from '../src/ui/results-notice.ts'

/**
 * The subagents' reports in the coordinator's thread (`timeline.part:delegation.results`): a quiet summary line, then
 * each reporting subagent by title, outcome and one-line result — a failed one says what failed — and consecutive
 * reports grouped into one row.
 */

const at = new Date(2026, 11, 3, 22, 4).getTime()
const later = at + 7 * 60_000
const clock = new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const laterClock = new Date(later).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

const results = (children: DelegationResults['children'], resumed: DelegationResults['resumed'] = []): DelegationResults => ({ children, resumed })
const parser = { threadId: 'child-1', runId: 'run-1', title: 'Parser', state: 'completed', text: '## SHOWCASE\n1. Parser done' }
const lexer = { threadId: 'child-2', runId: 'run-2', title: 'Lexer', state: 'failed', text: '', reason: 'ModelError: the model rejected the request' }
const printer = { threadId: 'child-3', runId: 'run-3', title: 'Printer', state: 'cancelled', text: 'stopped by the person' }

const report = (data: DelegationResults, messageId: string, when: number) => ({ messageId, at: when, data })

const loaded = (reports: ReadonlyArray<ReturnType<typeof report>>, props: { readonly parts?: string } = {}, now = at) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ResultsNoticeNoDeps, props)

    s.expectHas(ReadResults.make()).resolve(ReadResults, ResultsNoticeMessage.Loaded({ reports: [...reports], now }))
    return s
  })

const row = (threadId: string) => Locator.attr('data-thread', threadId)
const partOf = (threadId: string, name: string) => Locator.inside(row(threadId), Locator.attr('data-part', name))

describe('the notice of a subagent report', () => {
  it.effect('its slot item draws the delegation.results part grouped with the reports after it, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(resultsNoticeItem, {
        _tag: 'SlotItem',
        plugin: 'delegation',
        slot: 'timeline.part:delegation.results',
        id: 'delegation.results',
        title: 'Subagent results',
        group: true,
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/results-notice' },
      })
      assert.strictEqual(resultsNoticeIsland.component, ResultsNotice)
      assert.strictEqual(resultsNoticeIsland.events, IslandEvents)
    }),
  )

  it.effect('one report names each subagent, its outcome and its one-line result; a press opens its thread', () =>
    Effect.gen(function* () {
      const s = yield* loaded([report(results([parser, lexer, printer]), 'm1', at)])
      s.expect(Locator.attr('data-part', 'subagent-reported')).toHaveText(`3 subagents reported back· 2 failed${clock}`)
      s.expect(Locator.attr('data-part', 'subagent-result')).toHaveCount(3)
      // The parser's closing message opens with a heading: its result is the first line that carries words.
      s.expect(partOf('child-1', 'subagent-result-title')).toHaveText('Parser')
      s.expect(partOf('child-1', 'subagent-result-outcome')).toHaveText('Done')
      s.expect(partOf('child-1', 'subagent-result-detail')).toHaveText('Parser done')
      s.expect(row('child-1')).toHaveAttribute('data-state', 'completed')
      s.click(Locator.inside(row('child-1'), Locator.attr('data-part', 'subagent-result-open'))).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-1' } }),
      )
    }),
  )

  it.effect('a failed subagent says what failed inline, a stopped one says stopped, and a failure with no words still says so', () =>
    Effect.gen(function* () {
      const s = yield* loaded([report(results([lexer, printer, { threadId: 'child-4', runId: 'run-4', title: 'Docs', state: 'failed', text: '' }]), 'm1', at)])
      s.expect(partOf('child-2', 'subagent-result-outcome')).toHaveText('Failed')
      s.expect(partOf('child-2', 'subagent-result-detail')).toHaveText('ModelError: the model rejected the request')
      s.expect(row('child-2')).toHaveAttribute('data-state', 'failed')
      s.expect(partOf('child-3', 'subagent-result-outcome')).toHaveText('Stopped')
      s.expect(partOf('child-3', 'subagent-result-detail')).toHaveText('stopped by the person')
      s.expect(partOf('child-4', 'subagent-result-outcome')).toHaveText('Failed')
      s.expect(partOf('child-4', 'subagent-result-detail')).toHaveText('ended without a message')
      s.expect(Locator.attr('data-part', 'subagent-reported')).toHaveText(`3 subagents reported back· 3 failed${clock}`)
    }),
  )

  // Owner, 2026-12-21: a subagent whose background task still ran was drawn red and counted as failed.
  it.effect('a waiting subagent reads as waiting, with its own icon, and is not counted as failed', () =>
    Effect.gen(function* () {
      const waiting = { threadId: 'child-5', runId: 'run-5', title: 'Indexer', state: 'waiting', text: '', reason: 'A background task is still running' }
      const s = yield* loaded([report(results([parser, lexer, waiting]), 'm1', at)])
      s.expect(Locator.attr('data-part', 'subagent-reported')).toHaveText(`3 subagents reported back· 1 failed· 1 waiting${clock}`)
      s.expect(row('child-5')).toHaveAttribute('data-state', 'waiting')
      s.expect(partOf('child-5', 'subagent-result-outcome')).toHaveText('Waiting')
      s.expect(partOf('child-5', 'subagent-result-detail')).toHaveText('A background task is still running')
      s.expect(partOf('child-5', 'subagent-result-icon')).toHaveAttribute('data-outcome', 'waiting')
      s.expect(partOf('child-2', 'subagent-result-icon')).toHaveAttribute('data-outcome', 'failed')
      s.expect(partOf('child-1', 'subagent-result-icon')).toHaveAttribute('data-outcome', 'done')
    }),
  )

  it.effect('consecutive reports of one subagent each group into one row, listing every subagent once in report order', () =>
    Effect.gen(function* () {
      const s = yield* loaded([report(results([parser]), 'm1', at), report(results([lexer]), 'm2', later), report(results([parser]), 'm3', later)])
      s.expect(Locator.attr('data-part', 'subagent-reported')).toHaveText(`2 subagents reported back· 1 failed${laterClock}`)
      s.expect(Locator.attr('data-part', 'subagent-result')).toHaveCount(2)
      s.expect(partOf('child-1', 'subagent-result-outcome')).toHaveText('Done')
      s.expect(partOf('child-2', 'subagent-result-outcome')).toHaveText('Failed')
      s.expect(partOf('child-2', 'subagent-result-detail')).toHaveText('ModelError: the model rejected the request')
    }),
  )

  it.effect("a lone report of a turn's subagents is a quiet link to that turn's list, with the subagents listed under it", () =>
    Effect.gen(function* () {
      const s = yield* loaded([report({ ...results([parser, lexer]), turnRunId: 'turn-1' }, 'm1', at)])
      const line = Locator.attr('data-part', 'subagent-reported')
      s.expect(line).toHaveText(`Subagents reported back${clock}`)
      s.expect(line).toHaveAttribute('data-turn-link', 'turn-1')
      s.click(line).emitted(IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId: 'turn-1' } }))
      s.expect(partOf('child-1', 'subagent-result-title')).toHaveText('Parser')
      s.expect(partOf('child-2', 'subagent-result-outcome')).toHaveText('Failed')
    }),
  )

  it.effect('a resumed child keeps its line and Open thread', () =>
    Effect.gen(function* () {
      const s = yield* loaded([report(results([parser], [{ threadId: 'child-4', title: 'Docs' }]), 'm1', at)])
      s.expect(Locator.attr('data-part', 'subagent-resumed')).toHaveText('Subagent handed its task back, resumedDocsOpen thread')
      s.click(Locator.attr('data-part', 'subagent-resumed-open')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-4' } }))
    }),
  )

  it.effect('the parts prop decodes a grouped run and the params decode a lone part, each refusing unreadable data', () =>
    Effect.sync(() => {
      const grouped = reportsFromParts(
        JSON.stringify([
          { messageId: 'm1', at, data: JSON.stringify(results([parser])) },
          { messageId: 'm2', at: later, data: JSON.stringify(results([lexer])) },
        ]),
      )
      assert.isTrue(Option.isSome(grouped))
      assert.deepStrictEqual(
        Option.getOrThrow(grouped).map(each => [each.messageId, each.at, each.data.children.map(child => child.title)]),
        [
          ['m1', at, ['Parser']],
          ['m2', later, ['Lexer']],
        ],
      )
      const lone = reportsFromParams({ messageId: 'm1', at: String(at), data: JSON.stringify(results([parser])) })
      assert.deepStrictEqual(
        Option.getOrThrow(lone).map(each => [each.messageId, each.at]),
        [['m1', at]],
      )
      assert.isTrue(Option.isNone(reportsFromParams({ data: 'not json' })), 'an unreadable part is refused')
      assert.isTrue(Option.isNone(reportsFromParts(JSON.stringify([{ messageId: 'm1', at, data: '{' }]))), 'an unreadable part in a grouped run is refused')
    }),
  )

  it.effect('a grown parts prop is drawn at once', () =>
    Effect.gen(function* () {
      const first = report(results([parser]), 'm1', at)
      const second = report(results([lexer]), 'm2', later)
      const partOfReport = (entry: ReturnType<typeof report>, at: number) => ({
        messageId: entry.messageId,
        at,
        data: JSON.stringify(entry.data),
      })
      const s = yield* loaded([first], { parts: JSON.stringify([partOfReport(first, at)]) })
      s.expect(row('child-1')).toExist()
      s.expect(row('child-2')).toBeAbsent()
      s.props({ parts: JSON.stringify([partOfReport(first, at), partOfReport(second, later)]) })
      s.expect(row('child-2')).toExist()
      s.expect(Locator.attr('data-part', 'subagent-reported')).toHaveText(/2 subagents reported back[\s\S]*1 failed/u)
    }),
  )

  it.effect('a part it cannot read says where the results are instead', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ResultsNoticeNoDeps, {})
      s.expectHas(ReadResults.make()).resolve(ReadResults, ResultsNoticeMessage.Failed({ message: 'This report of the subagents could not be read.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('This report of the subagents could not be read.')
    }),
  )
})
