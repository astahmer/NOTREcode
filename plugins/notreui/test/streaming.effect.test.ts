// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Effect, Schema } from 'effect'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { parseProgram } from '../src/lang/parse.ts'
import type { Value } from '../src/lang/types.ts'
import card from '../src/ui/card.ts'
import { CardState } from '../src/ui/card-chrome.ts'
import { previewOf } from '../src/ui/preview.ts'
import scenes, { programs } from '../ui/scenes.ts'
import { upstreamPrograms } from './upstream-programs.ts'

/**
 * A card drawn while its comment streams: what each cut of a program reads as, and the one card the page keeps from the
 * first characters to the stored state.
 */

const rootOf = (source: string, open: boolean): Value =>
  evaluateProgram(parseProgram(source, { open }), { card: { vars: {}, initials: {} }, shared: { vars: {}, initials: {} } }).root
const open = (source: string) => JSON.stringify(rootOf(source, true))
const whole = (source: string) => JSON.stringify(rootOf(source, false))

describe('a program still being written', () => {
  it('reads its last statement up to the last whole value', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['root = Card("Sales", [Metric("Orders", 12', 'root = Card("Sales", [Metric("Orders")])'],
      ['root = Card("Sales", [Metric("Orders", 1284, "+5', 'root = Card("Sales", [Metric("Orders", 1284)])'],
      ['root = LineChart("Day", ["Mon", "Tue"], [Series("A", [52, 61, 5', 'root = LineChart("Day", ["Mon", "Tue"], [Series("A", [52, 61])])'],
      ['root = Table(["A"], [["x", 1], ["y", ', 'root = Table(["A"], [["x", 1]])'],
      // Prose word by word, quotes and commas inside it included.
      ['root = Text("It said \\"no\\", then sto', 'root = Text("It said \\"no\\", then")'],
      // A map key without its value, and half a condition, wait.
      ['root = Card("A", [], {id: "x", mode: ', 'root = Card("A", [], {id: "x"})'],
      ['root = Card("A", [Text(1 > 2 ? "yes"', 'root = Card("A", [])'],
      ['root = Card("A") // note, with (brackets', 'root = Card("A")'],
    ]
    for (const [cut, reads] of cases) assert.strictEqual(open(cut), whole(reads), cut)
  })

  it('never shows a figure nobody wrote: a helper or a sum waits until it is whole', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['root = Table(["A"], [["x", 268, money(13', 'root = Table(["A"], [])'],
      ['root = Metric("Spend", money(13400, "$"', 'root = Metric("Spend")'],
      ['root = Metric("Spend", sum([1, 2], [3', 'root = Metric("Spend")'],
      ['root = Metric("Mean", sum([1, 2, 3])', 'root = Metric("Mean")'],
      ['root = Metric("Mean", (4 + 5) ', 'root = Metric("Mean")'],
      ['root = Metric("Mean", sum([1, 2, 3]) / 3, ', 'root = Metric("Mean", 2)'],
    ]
    for (const [cut, reads] of cases) assert.strictEqual(open(cut), whole(reads), cut)
    assert.strictEqual(open('root = Card("A", [Text("b"), DiffCard("a.json", "one", "on'), whole('root = Card("A", [Text("b")])'))
  })

  it('leaves a computed value out until every name it reads is whole', () => {
    const card = 'root = Card("A", [Metric("Total", money(total, "$")), Metric("Rows", sum(rows))])'
    const held = whole('root = Card("A", [Metric("Total", null), Metric("Rows", null)])')
    assert.strictEqual(open(`${card}\n`), held)
    assert.strictEqual(open(`${card}\nrows = [1, 2, `), held)
    assert.strictEqual(open(`${card}\nrows = [1, 2, 3]\nbase = 5\ntotal = base + 1\n`), whole(`${card}\nrows = [1, 2, 3]\ntotal = 6`))
  })

  it.effect('draws no mark for a value that has not arrived, and a chart never loses a mark as it grows', () =>
    Effect.gen(function* () {
      const drawn = (source: string) =>
        HtmlScene.make(previewOf(rootOf(source, true), { locked: true }), {}).pipe(
          Effect.map(scene => ({
            marks: scene.all(Locator.attr('data-notreui-mark')).length,
            text: scene
              .all(Locator.attr('data-notreui-preview'))
              .map(node => Locator.textOf(node))
              .join(''),
          })),
        )
      for (const cut of ['root = Card("A", [BarChart("Upload", ["Mon", "Tue"], ', 'root = Card("A", [DonutChart("Spend", [["Rent", 80'])
        assert.strictEqual((yield* drawn(cut)).marks, 0, cut)
      assert.notMatch((yield* drawn('root = Card("A", [Progress("Upload", 8')).text, /\d/u)
      assert.notMatch((yield* drawn('root = Card("A", [ProductCard("Mug", "", "x", [4')).text, /\d/u)
      let marks = 0
      for (let end = 20; end <= program.length; end += 3) {
        const now = (yield* drawn(program.slice(0, end))).marks
        assert.isAtLeast(now, marks, `a mark went away at character ${end}`)
        marks = now
      }
      assert.isAbove(marks, 0)
    }).pipe(Effect.scoped),
  )

  it('never shows half an address, a half-written word or half a name', () => {
    for (const cut of ['root = Card("A", [Image("https://example.com/a b', 'root = Card("A", [Badge("ok", "succ', 'root = Card("A", [Met'])
      assert.notMatch(open(cut), /example|succ|Met/u, cut)
  })

  it('draws a comment about to close as the program it ends', () => {
    for (const tail of ['', '\n', '\n-', '\n--']) assert.strictEqual(open(`root = Card("A", [Text("b")])${tail}`), whole('root = Card("A", [Text("b")])'), tail)
  })

  it('draws from the first cut that can on to the whole program, at every character of the 52 upstream programs', () => {
    for (const [name, source] of Object.entries(upstreamPrograms)) {
      let started = false
      for (let end = 0; end <= source.length; end++) {
        const draws = CardState.draws(rootOf(source.slice(0, end), true))
        assert.isTrue(draws || !started, `${name}: the card vanished at character ${end}`)
        started = draws
      }
      assert.isTrue(started, name)
    }
  })

  it.effect('renders whatever is cut, without a component throwing', () =>
    Effect.gen(function* () {
      for (const source of Object.values(upstreamPrograms))
        for (let end = 20; end < source.length; end += 97) {
          const root = rootOf(source.slice(0, end), true)
          if (CardState.draws(root)) yield* HtmlScene.make(previewOf(root, { locked: true }), {})
        }
    }).pipe(Effect.scoped),
  )
})

/** Resolves once `predicate` holds: the card's reads answer on their own fibers. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(Effect.timeout('3 seconds'))

const program = programs['notreui-populated']
const comment = `<!--notreui\n${program}\n-->`
/** The reply as it grows: into the title, the metrics, the chart, the table, then closed. */
const steps = ['Card("Weekly', 'money(48210, "$"),', 'Series("This week", [52, 61', '["Speakers", 268', '\n-->'].map(until =>
  comment.slice(0, comment.indexOf(until) + until.length),
)

const Reply = Html.component({ name: 'StreamingReply', model: Schema.Number, message: UiSchema.TaggedEnum({ Next: {} }) }).make({
  init: $ => $.set(0),
  update: { Next: $ => $.set($.model + 1) },
  view: (h, step) =>
    h.div.children(
      h.button.attr('data-next', '').on('click', { _tag: 'Next' }).children('next'),
      ...markdownNodes<{ readonly _tag: 'Next' }>(h, steps[step] ?? '', { threadId: 't1', token: () => null, image: (_, label) => label }),
    ),
})

describe('the card while its reply streams', () => {
  it.live('grows in place, reads nothing until the comment closes, then takes presses on the same card', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'markdown.comment:notreui' ? [{ id: 'notreui.card' }] : []),
        load: () => Promise.resolve(card),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const asked: Array<string> = []
      const kernel = yield* SceneKernel.make({
        scene: 'notreui-populated',
        fixtures: scenes.scenes.find(scene => scene.id === 'notreui-populated')?.fixtures ?? [],
        park: operation => {
          asked.push(operation)
          return false
        },
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(Reply, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
      const island = () => element.querySelector('[data-notreui-card-island]')
      const next = () => element.querySelector<HTMLButtonElement>('[data-next]')?.click()

      yield* settled(element, () => element.querySelector('[data-notreui-building]') !== null)
      const first = island()
      for (const [text, absent] of [
        ['$48,210', 'By day'],
        ['By day', 'Headphones'],
        ['Headphones', 'Why did Friday spike?'],
      ] as const) {
        next()
        yield* settled(element, () => element.textContent?.includes(text) === true)
        assert.notInclude(element.textContent, absent)
        assert.strictEqual(island()?.getAttribute('aria-busy'), 'true')
      }
      assert.deepStrictEqual(asked, [])

      next()
      yield* settled(element, () => island()?.getAttribute('aria-busy') === 'false')
      assert.strictEqual(island(), first, 'one card from the first characters to the stored state')
      assert.isNull(element.querySelector('[data-notreui-building]'))
      assert.includeMembers(asked, ['notreui.state.get'])
      const chip = [...element.querySelectorAll('button')].find(button => button.textContent?.includes('Why did Friday spike?'))
      assert.isFalse(chip?.disabled)
    }).pipe(Effect.scoped),
  )
})
