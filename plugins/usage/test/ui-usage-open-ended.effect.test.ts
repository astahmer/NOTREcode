// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultFilters } from '../src/ui/usage-model.ts'
import { LoadTools, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'

/**
 * 2026-12-19: runs.drive, runs.body, agent.events and runs.watch topped the Tools ranking by p95, because a stream or a
 * run's drive lasts as long as what it follows. They get their own table, so the first one ranks the calls someone waits on.
 */

const operation = (operationId: string, p95Ms: number, openEnded: boolean) => ({
  operationId,
  plugin: 'runs',
  calls: 3,
  failures: 0,
  callers: { agent: 3 },
  p50Ms: 1,
  p95Ms,
  openEnded,
})

const ids = ['agent.events', 'runs.drive', 'threads.model']

const idsIn = (s: { all: (locator: Locator.Locator) => ReadonlyArray<Locator.Node> }, table: string) =>
  s.all(Locator.inside(Locator.attr('id', table), Locator.attr('data-part', 'usage-tool'))).map(row => ids.find(id => Locator.textOf(row).startsWith(id)))

describe('the Tools tab', () => {
  it.effect('lists streams and runs apart from the calls someone waits on', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(
          LoadTools,
          UsageMessage.LoadedTools({
            key: UsageUrl.toolsKey(defaultFilters),
            operations: [operation('runs.drive', 600_000, true), operation('threads.model', 1_200, false), operation('agent.events', 30_000, true)],
          }),
        )
      assert.deepStrictEqual(idsIn(s, 'usage-tools-table'), ['threads.model'])
      assert.deepStrictEqual(idsIn(s, 'usage-tools-open-table').sort(), ['agent.events', 'runs.drive'])
      s.expect(Locator.attr('id', 'usage-tools-open-title')).toHaveText('Streams and runs')
    }),
  )
})
