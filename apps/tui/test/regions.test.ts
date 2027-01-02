import { assert, describe, it } from '@effect/vitest'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import { type Model, TuiModel } from '../src/app/model.ts'
import { coreItemOf, type TuiRegion, tuiRegions } from '../src/app/regions.ts'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { type Rect, type Screen } from '../src/render/screen.ts'

/**
 * AGENTS.md golden rule 1: every region the TUI paints is a named part. The frame reports each part it drew with the
 * rectangle it drew into, so a test can prove nothing is painted outside a named part, and the named set is the same in
 * every state and at every size.
 */

/** The empty-thread draft as the app draws it: ready. */
const draft = (width: number, height: number, change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width, height, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  ...change,
})

/** A card view as `ContextCards.view` answers it: `needs` set puts it in the thread card, else in the lines above the composer. */
const card = (id: string, needs: string | null): ContextCardView => ({
  id: `checks.${id}`,
  plugin: 'checks',
  title: id,
  icon: null,
  needs,
  summary: `${id} summary`,
  delta: null,
  deltaTip: null,
  deltaShort: null,
  facts: [],
  rows: [],
  actions: [{ id: 'retry', title: 'Retry', icon: null, command: 'page.checks.retry', input: {}, primary: true, places: false, quiet: false }],
  island: null,
  strip: 'always',
})

const contributed = new Set<TuiRegion>(['tui.thread.card', 'tui.composer.above', 'tui.status'])

/** Every state the frame can be in, at the two sizes a terminal is checked at (and the too-small threshold). */
const states: ReadonlyArray<{ readonly id: string; readonly model: Model }> = [
  { id: 'empty thread', model: draft(80, 24) },
  { id: 'empty thread, wide', model: draft(120, 40) },
  { id: 'sidebar focused', model: draft(80, 24, { focus: 'sidebar' }) },
  { id: 'slash menu open', model: draft(80, 24, { composer: { text: '/th', caret: 3 } }) },
  { id: 'mention list open', model: draft(80, 24, { composer: { text: '@rea', caret: 4 } }) },
  { id: 'palette overlay', model: draft(80, 24, { overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 0 } }) },
  { id: 'help overlay', model: draft(120, 40, { overlay: { _tag: 'Help', page: 'current', scroll: 0 } }) },
  { id: 'too small', model: draft(20, 5) },
  {
    id: 'thread with cards',
    model: draft(120, 40, { selected: 't1', cards: { thread: 't1', views: [card('failing', '1 check failed'), card('quiet', null)] } }),
  },
]

const inside = (rect: Rect, x: number, y: number): boolean => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height

/** Every cell holding a drawn character, as its coordinates. A wide grapheme's continuation cell holds '' and is skipped. */
const painted = (screen: Screen): ReadonlyArray<{ readonly x: number; readonly y: number; readonly char: string }> => {
  const cells: Array<{ x: number; y: number; char: string }> = []
  for (let y = 0; y < screen.height; y++)
    for (let x = 0; x < screen.width; x++) {
      const char = screen.chars[y * screen.width + x] ?? ' '
      if (char !== ' ' && char !== '') cells.push({ x, y, char })
    }
  return cells
}

describe('the frame names every region it paints', () => {
  it('reports one region per part drawn, each named from the one list', () => {
    for (const { id, model } of states) {
      const frame = view(model, darkTheme)
      assert.isAbove(frame.regions.length, 0, `${id}: a frame names its parts`)
      for (const region of frame.regions) {
        assert.include(tuiRegions, region.name, `${id}: ${region.name} is a named region`)
        assert.isAbove(region.items.length, 0, `${id}: ${region.name} names what fills it`)
        if (!contributed.has(region.name)) assert.deepStrictEqual(region.items, [coreItemOf(region.name)], `${id}: ${region.name} holds its built-in item`)
        assert.isAtLeast(region.rect.width, 0, `${id}: ${region.name} has a width`)
        assert.isAtLeast(region.rect.height, 0, `${id}: ${region.name} has a height`)
      }
    }
  })

  it('paints no cell outside a named region', () => {
    for (const { id, model } of states) {
      const frame = view(model, darkTheme)
      const orphans = painted(frame.screen).filter(cell => !frame.regions.some(region => inside(region.rect, cell.x, cell.y)))
      assert.deepStrictEqual(
        orphans,
        [],
        `${id}: every drawn cell belongs to a region (first orphan: ${orphans[0] === undefined ? 'none' : `${orphans[0].char} at ${orphans[0].x},${orphans[0].y}`})`,
      )
    }
  })

  it('names the same regions in every state, and each of them shows somewhere', () => {
    const seen = new Set<TuiRegion>()
    for (const { id, model } of states) {
      const names = new Set(view(model, darkTheme).regions.map(region => region.name))
      assert.isTrue(names.size === view(model, darkTheme).regions.length, `${id}: a region is reported once per frame`)
      for (const name of names) seen.add(name)
    }
    assert.deepStrictEqual([...seen].sort(), [...tuiRegions].sort(), 'the states together cover the whole named set')
  })

  it('draws the too-small message as its own region, centred on the one line it takes', () => {
    const frame = view(draft(20, 5), darkTheme)
    assert.deepStrictEqual(
      frame.regions.map(region => region.name),
      ['tui.too-small'],
      'a terminal below the minimum draws the one message',
    )
    const [message] = frame.regions
    assert.strictEqual(message?.rect.y, 2, 'the message sits on the middle row')
    assert.strictEqual(message?.rect.height, 1)
  })
})
