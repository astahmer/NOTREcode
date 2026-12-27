// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import type { StatusRow } from '@notrecode/runtime-contracts/status-items'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { RailThreads, RailThreadsMessage, railThreadsComponent } from '../src/ui/rail-threads.ts'

/**
 * The threads over a folded sidebar's rail (`shell.rail-threads`): the ones that run and the ones that need the person, a
 * tile each, name and state readable without colour (its letter, its state mark, the tip and the button's own name), the
 * last tile counting what the rail has no room for, and a press opening the thread.
 */

const now = 1_796_490_000_000

const row = (id: string, title: string, over: Partial<StatusRow> = {}): StatusRow => ({
  id,
  title,
  detail: 'Asks you a question',
  at: null,
  since: now - 60_000,
  state: 'asks',
  model: 'claude-code/opus',
  account: '',
  depth: 0,
  parent: '',
  command: { command: 'page.thread.open', input: { threadId: id, title } },
  ...over,
})

/** The answer `threads.atWork { includeFailed: true }` gives: what needs a person, then what runs. */
const listed = (options: { readonly needs: number; readonly failed: number; readonly running: number }) => ({
  groups: [
    ...(options.needs === 0
      ? []
      : [
          {
            id: 'asks',
            title: 'Needs you',
            folded: false,
            rows: Array.from({ length: options.needs }, (_, at) => row(`asks-${String(at)}`, `Question ${String(at + 1)}`)),
          },
        ]),
    ...(options.failed === 0
      ? []
      : [
          {
            id: 'failed',
            title: 'Failed',
            folded: false,
            rows: Array.from({ length: options.failed }, (_, at) =>
              row(`failed-${String(at)}`, `Broken ${String(at + 1)}`, { state: 'asks', detail: 'The last turn failed' }),
            ),
          },
        ]),
    ...(options.running === 0
      ? []
      : [
          {
            id: 'working',
            title: 'Working',
            folded: false,
            rows: Array.from({ length: options.running }, (_, at) =>
              row(`running-${String(at)}`, `Busy ${String(at + 1)}`, { state: 'working', detail: 'Using Read' }),
            ),
          },
        ]),
    // Threads in line and threads that only wait move nothing and ask nothing: the rail draws neither.
    { id: 'waiting', title: 'Waiting', folded: false, rows: [row('waits-1', 'Waits for a timer', { state: 'waiting', detail: 'Waits for an event' })] },
  ],
})

const mounted = Effect.map(HtmlScene.make(railThreadsComponent, {}), s =>
  s.subscription('listed', RailThreadsMessage.Listed({ rows: listed({ needs: 1, failed: 1, running: 1 }) })),
)

describe('the rail’s threads', () => {
  it.effect('draws what needs the person first, then what runs, and nothing that only waits', () =>
    Effect.gen(function* () {
      const s = yield* mounted
      s.expect(Locator.attr('data-rail-thread')).toHaveCount(3)
      // Needs your answer: the amber halo mark, the thread's own letter, and the state in the tip and the name.
      s.expect(Locator.attr('data-rail-thread', 'asks-0')).toHaveAttribute('aria-label', 'Question 1: Asks you a question')
      s.expect(Locator.attr('data-rail-thread', 'asks-0')).toHaveAttribute('data-tip', 'Question 1 · Asks you a question')
      s.expect(Locator.attr('data-rail-thread', 'asks-0')).toHaveText('Q')
      s.expect(Locator.inside(Locator.attr('data-rail-thread', 'asks-0'), Locator.attr('data-state', 'waiting'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-rail-thread', 'failed-0'), Locator.attr('data-state', 'failed'))).toExist()
      s.expect(Locator.attr('data-rail-thread', 'failed-0')).toHaveAttribute('aria-label', 'Broken 1: The last turn failed')
      s.expect(Locator.inside(Locator.attr('data-rail-thread', 'running-0'), Locator.attr('data-state', 'working'))).toExist()
      s.expect(Locator.attr('data-rail-thread', 'waits-1')).toBeAbsent()
    }),
  )

  it.effect('a press opens the thread; the last tile opens the thread list', () =>
    Effect.gen(function* () {
      const s = yield* mounted
      // The row's own command, from `threads.atWork`: the rail presses what the thread list presses, and nothing of its
      // own. Its `page.` prefix comes off, as every island runs a row's command.
      s.click(Locator.attr('data-rail-thread', 'running-0')).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'running-0', title: 'Busy 1' } }),
      )
      s.subscription('listed', RailThreadsMessage.Listed({ rows: listed({ needs: 4, failed: 4, running: 4 }) }))
      s.click(Locator.attr('data-rail-threads-more')).emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'threads' } }))
    }),
  )

  it.effect('nothing that runs leaves the rail as it was, and twelve such threads leave four tiles and a +8', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(railThreadsComponent, {})
      s.subscription('listed', RailThreadsMessage.Listed({ rows: listed({ needs: 0, failed: 0, running: 0 }) }))
      s.expect(Locator.attr('data-rail-thread')).toBeAbsent()
      s.subscription('listed', RailThreadsMessage.Listed({ rows: listed({ needs: 4, failed: 4, running: 4 }) }))
      s.expect(Locator.attr('data-rail-thread')).toHaveCount(4)
      s.expect(Locator.attr('data-rail-threads-more')).toHaveText('+8')
      s.expect(Locator.attr('data-rail-threads-more')).toHaveAttribute('aria-label', '8 more threads')
    }),
  )
})

describe('the tiles a folded rail draws', () => {
  it('keeps five when they fit, and four plus the count when they do not', () => {
    const five = RailThreads.tiles(listed({ needs: 3, failed: 1, running: 1 }))
    expect(five.tiles).toHaveLength(5)
    expect(five.more).toBe(0)
    const twelve = RailThreads.tiles(listed({ needs: 4, failed: 4, running: 4 }))
    expect(twelve.tiles.map(tile => tile.id)).toEqual(['asks-0', 'asks-1', 'asks-2', 'asks-3'])
    expect(twelve.more).toBe(8)
  })

  it('names a state per group and the thread’s first letter', () => {
    const { tiles } = RailThreads.tiles(listed({ needs: 1, failed: 1, running: 1 }))
    expect(tiles.map(tile => [tile.state, tile.detail])).toEqual([
      ['waiting', 'Asks you a question'],
      ['failed', 'The last turn failed'],
      ['working', 'Using Read'],
    ])
    expect(RailThreads.initialOf('  a thread with no name yet')).toBe('A')
    expect(RailThreads.initialOf('')).toBe('·')
  })

  it('carries the row’s own command, and none when its row has none', () => {
    const { tiles } = RailThreads.tiles(listed({ needs: 1, failed: 0, running: 0 }))
    expect(tiles[0]?.command).toEqual({ command: 'page.thread.open', input: { threadId: 'asks-0', title: 'Question 1' } })
    const commandless = RailThreads.tiles({ groups: [{ id: 'working', title: 'Working', folded: false, rows: [row('bare', 'Bare', { command: null })] }] })
    expect(commandless.tiles[0]?.command).toBeNull()
  })
})
