import { assert, describe, it } from '@effect/vitest'
import type { Thread, ThreadsEvent } from '@notrecode/threads/contracts'
import { Lists } from '../src/app/lists.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Msg, TuiModel } from '../src/app/model.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { charInput } from './harness.ts'

/**
 * The sidebar's search answers apart from the thread feed: a hit is a thread the feed may take away, before the answer
 * or after it. The keys go through the real decoder and `step`; each answer is built from the command the search issued.
 */

const thread = (id: string): Thread => ({
  id,
  title: `Title of ${id}`,
  project: null,
  createdBy: { id: 'local', kind: 'human', installation: null },
  createdAt: 0,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

type Search = Extract<Command, { readonly _tag: 'SearchThreads' }>

/** The sidebar of a TUI that lists `own`, with its search open. The found threads match by their messages, not by title. */
const searching = () => {
  let model = TuiModel.initial({ width: 140, height: 30, channel: 'local' })
  const searches: Array<Search> = []
  const decode = makeInputDecoder()
  const send = (msg: Msg) => {
    const next = step(model, msg, [])
    model = next.model
    searches.push(...next.commands.filter(command => command._tag === 'SearchThreads'))
  }
  const type = (typed: string) => {
    for (const char of typed) for (const event of decode(charInput(char))) send({ _tag: 'Input', event })
  }
  const feed = (event: ThreadsEvent) => send({ _tag: 'Threads', event })
  feed({ _tag: 'Snapshot', threads: [thread('own')] })
  model = { ...model, connection: 'ready', focus: 'sidebar' }
  type('/')
  return {
    type,
    feed,
    /** Types `text` and hands back the search it issued last. */
    ask: (text: string): Search => {
      type(text)
      const search = searches.at(-1)
      if (search === undefined) throw new Error(`typing ${text} searched nothing`)
      return search
    },
    /** The server's answer to `search`: these threads. */
    answer: (search: Search, ids: ReadonlyArray<string>) =>
      send({ ...search, _tag: 'SearchHits', hits: ids.map(id => ({ thread: thread(id), snippet: 'zq', matches: 1 })) }),
    move: (index: number) => {
      model = { ...model, sidebar: { ...model.sidebar, index } }
    },
    rows: () => Lists.sidebarThreads(model).map(each => each.id),
    index: () => model.sidebar.index,
  }
}

describe('the sidebar search, for a thread taken away', () => {
  // Planted fault: take the thread out of the listed rows only, and its hit stays, with the cursor past the last row.
  it('drops a hit when the feed removes its thread, and keeps the cursor on a row', () => {
    const tui = searching()
    tui.answer(tui.ask('zq'), ['kept', 'gone'])
    assert.deepStrictEqual(tui.rows(), ['kept', 'gone'])
    tui.move(1)
    tui.feed({ _tag: 'Removed', thread: 'gone' })
    assert.deepStrictEqual(tui.rows(), ['kept'])
    assert.strictEqual(tui.index(), 0)
  })

  // Planted fault: clamp the cursor to the listed threads instead of the rows drawn, and any event moves it off a hit.
  it('leaves the cursor on a hit when another thread changes', () => {
    const tui = searching()
    tui.answer(tui.ask('zq'), ['kept', 'other'])
    tui.move(1)
    tui.feed({ _tag: 'Upserted', thread: thread('own') })
    assert.strictEqual(tui.index(), 1)
  })

  // Planted faults: draw an answer as it comes, and a thread removed while the server searched is back; hold a removal
  // against every later search, and a thread shared again is never found.
  it('leaves out a thread removed after the search was asked for, and finds it when asked again', () => {
    const tui = searching()
    const before = tui.ask('zq')
    tui.feed({ _tag: 'Removed', thread: 'gone' })
    tui.answer(before, ['kept', 'gone'])
    assert.deepStrictEqual(tui.rows(), ['kept'])
    tui.answer(tui.ask('x'), ['kept', 'gone'])
    assert.deepStrictEqual(tui.rows(), ['kept', 'gone'])
  })

  // Planted fault: never lift a removal, and a thread restored while the server searched is missing from its hits.
  it('keeps a thread the feed sent again before the answer', () => {
    const tui = searching()
    const before = tui.ask('zq')
    tui.feed({ _tag: 'Removed', thread: 'back', cursor: 'g:5' })
    tui.feed({ _tag: 'Upserted', thread: thread('back'), cursor: 'g:6' })
    tui.answer(before, ['back'])
    assert.include(tui.rows(), 'back')
  })
})
