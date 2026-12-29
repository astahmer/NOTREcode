import { assert, describe, it } from '@effect/vitest'
import { openSession, openStatus, platform } from '@notrecode/web-plugin/testing'
import { Effect } from 'effect'
import type { Viewport } from '@notrecode/web-plugin/testing'
import { Asked, Created, ownerOf, type Page, phone, pictureOf } from './review-pages.ts'

/**
 * The bar under a review's picture, measured in a real browser (the owner, 29 December, on a 1375 px window: "overlapping
 * text"). Its tools (Before / After / Side by side, the arrow keys' hint, Outlines, Zoom, "Shown at N %", the words about
 * the difference) and its answers (the arrows, "Picture 1 of 4", Change this, Good) never cover one another and never
 * leave the bar, at every window from 390 px up, and just above each width where the review changes its layout. Each
 * state of the bar is measured: both pictures, side by side, Outlines off, enlarged, only an after picture, pictures of
 * two sizes, and a given answer. A window is swept within its layout: the desktop one from 768 px up, the phone one from
 * 390 to 767 px (a window that crosses 768 px draws the other shell). `NOTRECODE_SCREENSHOTS=1` writes `review-bar/{desktop,phone}-*.png`.
 */

const desktop = { name: 'desktop', width: 1375, height: 860 }
/** The pane widths (in px) where the review's bar changes its layout: `paneNarrow`, `paneCompact`, `paneTable`. */
const paneBreaks = [448, 672, 832]
/** The window width where the phone layout ends. */
const windowBreak = 768
const widest = 1920
/** A window whose picture pane is as wide as the owner's Reviews tab was in a 1375 px window. */
const ownerPane = 1140

interface Fault {
  readonly width: number
  readonly state: string
  readonly what: string
}

/** Two shades of a page, so the review outlines what differs; `size` gives pictures of two sizes. */
const page = (input: { readonly tone: string; readonly rows: number }) =>
  `<body style="margin:0;background:#fff;font:15px system-ui;padding:16px">${Array.from(
    { length: input.rows },
    (_, row) => `<p style="margin:0 0 10px;padding:8px;background:${row === 1 ? input.tone : '#eee'}">Row ${String(row + 1)}</p>`,
  ).join('')}</body>`

/** Everything in the bar that is drawn: each tool and each answer, with what it overflows by. */
const measure = (tab: Page) =>
  Effect.promise(() =>
    tab.evaluate(() => {
      // The one on screen: a review the page also holds out of sight draws a bar of no size.
      const bar = [...document.querySelectorAll<HTMLElement>('[data-review-tools]')].find(each => each.getBoundingClientRect().width > 0) ?? null
      if (bar === null) return { bar: null, change: 0, items: [] }
      const edge = bar.getBoundingClientRect()
      const items = [...bar.querySelectorAll<HTMLElement>(':scope > [data-review-look] > *, :scope > [data-review-answers] > *')].flatMap(item => {
        const box = item.getBoundingClientRect()
        if (box.width === 0 || box.height === 0 || getComputedStyle(item).visibility === 'hidden') return []
        const name = (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().slice(0, 40) || item.tagName
        return [{ name, left: box.left, right: box.right, top: box.top, bottom: box.bottom, spills: item.scrollWidth - item.clientWidth }]
      })
      const change = bar.parentElement?.getBoundingClientRect().width ?? 0
      return { bar: { left: edge.left, right: edge.right, top: edge.top, bottom: edge.bottom, window: innerWidth }, change, items }
    }),
  )

/** What is wrong with the bar at this width: two parts over each other, a part out of the bar, a bar out of the window. */
const faultsOf = (width: number, state: string, drawn: Effect.Success<ReturnType<typeof measure>>): Array<Fault> => {
  const faults: Array<Fault> = []
  const { bar, items } = drawn
  if (bar === null) return [{ width, state, what: 'no bar' }]
  const slack = 0.5
  if (bar.right > bar.window + slack) faults.push({ width, state, what: `the bar ends at ${String(bar.right)} in a ${String(bar.window)} px window` })
  for (const item of items) {
    if (item.left < bar.left - slack || item.right > bar.right + slack || item.top < bar.top - slack || item.bottom > bar.bottom + slack)
      faults.push({ width, state, what: `"${item.name}" leaves the bar` })
    if (item.spills > 1) faults.push({ width, state, what: `"${item.name}" is cut by ${String(item.spills)} px` })
  }
  for (const [index, one] of items.entries())
    for (const other of items.slice(index + 1)) {
      const across = Math.min(one.right, other.right) - Math.max(one.left, other.left)
      const down = Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top)
      if (across > slack && down > slack) faults.push({ width, state, what: `"${one.name}" and "${other.name}" overlap by ${String(Math.round(across))} px` })
    }
  return faults
}

/** One window's walk through the review's states, each measured at every width of its layout. */
const walk = Effect.fn('review bar walk')(function* (viewport: Viewport, range: { readonly from: number; readonly to: number }) {
  const { open, pageErrors, paths } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
  const tab = yield* open(viewport)
  const { call } = yield* ownerOf(tab)
  const put = (name: string, html: string, size: { readonly width: number; readonly height: number }) =>
    Effect.flatMap(pictureOf(tab, html, size), base64 => call('artifacts.put', { base64, name: `${name}.png` }, Created))
  const wide = { width: 1280, height: 800 }
  const before = yield* put('before', page({ tone: '#eee', rows: 6 }), wide)
  const after = yield* put('after', page({ tone: '#fd8', rows: 6 }), wide)
  const shorter = yield* put('shorter', page({ tone: '#fd8', rows: 5 }), { width: 1280, height: 760 })
  const smallBefore = yield* put('small-before', page({ tone: '#eee', rows: 3 }), { width: 320, height: 200 })
  const smallAfter = yield* put('small-after', page({ tone: '#fd8', rows: 3 }), { width: 320, height: 200 })
  const thread = yield* call('threads.create', { title: 'Review bar' }, Created)
  const asked = yield* call(
    'questions.ask',
    {
      threadId: thread.id,
      questions: [
        {
          question: 'Is the list good?',
          review: {
            changes: [
              { title: 'The second row is marked', before: before.id, after: after.id },
              { title: 'A new page', after: after.id },
              { title: 'One row less', before: before.id, after: shorter.id },
              { title: 'A small card', before: smallBefore.id, after: smallAfter.id },
            ],
          },
        },
      ],
    },
    Asked,
  )
  const shown = (selector: string) => tab.locator(selector).filter({ visible: true }).first()
  const press = (selector: string) => Effect.promise(() => (viewport.touch === true ? shown(selector).tap() : shown(selector).click()))
  const until = (selector: string) => Effect.promise(() => shown(selector).waitFor({ state: 'visible', timeout: 15_000 }))
  yield* Effect.promise(() => tab.goto(`${new URL(tab.url()).origin}/?thread=${encodeURIComponent(thread.id)}`))
  const look = `[data-question-look="${asked.questionId}"]`
  yield* openStatus(tab, '', look)
  yield* press(look)
  yield* until('[data-review-tools]')

  const at = (width: number) =>
    Effect.promise(async () => {
      await tab.setViewportSize({ width, height: viewport.height })
      await tab.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    })
  // Every width a step apart, and those just above each layout change: the pane's are found from how much narrower than
  // the window it is, at both ends of the range (with and without the list beside the picture).
  const offsets: Array<number> = []
  for (const width of [range.from, range.to]) {
    yield* at(width)
    offsets.push(width - (yield* measure(tab)).change)
  }
  const widths = new Set<number>([range.from, range.to])
  for (let width = range.from; width <= range.to; width += 10) widths.add(width)
  for (const above of [1, 4]) {
    widths.add(windowBreak + above)
    for (const pane of paneBreaks) for (const offset of offsets) widths.add(pane + offset + above)
  }
  const sweep = [...widths].filter(width => width >= range.from && width <= range.to).sort((a, b) => a - b)

  const faults: Array<Fault> = []
  let shots = 0
  const each = Effect.fn('measure every width')(function* (state: string) {
    for (const width of sweep) {
      yield* at(width)
      faults.push(...faultsOf(width, state, yield* measure(tab)))
    }
    shots += 1
    const name = `review-bar/${viewport.name}-${String(shots).padStart(2, '0')}-${state.replaceAll(' ', '-')}`
    // A desktop is also drawn where the owner's tab was as wide as the pane: the list beside the picture takes the rest.
    if (viewport.touch !== true) {
      yield* at(ownerPane)
      yield* paths.shoot(tab, `${name}-${String(ownerPane)}.png`)
    }
    yield* at(viewport.width)
    yield* paths.shoot(tab, `${name}.png`)
  })
  const next = Effect.fn('next change')(function* (title: string) {
    yield* press('[aria-label="Next change"]')
    yield* until(`[data-review-title]:has-text("${title}")`)
  })

  yield* at(viewport.width)
  yield* until('[data-review-outlines][aria-pressed="true"]')
  yield* each('both outlined')
  yield* press('[data-review-outlines]')
  yield* until('[data-review-outlines][aria-pressed="false"]')
  yield* each('both no outlines')
  // A phone has no room for the two side by side, and does not offer it.
  if (viewport.touch !== true) {
    yield* press('[data-review-show="both"]')
    yield* until('[data-review-show="both"][aria-pressed="true"]')
    yield* each('side by side')
    yield* press('[data-review-show="after"]')
  }
  yield* press('[data-review-answer="change"]')
  yield* until('[data-review-answer="change"][aria-pressed="true"]')
  yield* each('answered change')
  yield* next('A new page')
  yield* until('[data-review-diff="none"]')
  yield* each('only after')
  yield* next('One row less')
  yield* until('[data-review-diff="sizes"]')
  yield* each('two sizes')
  // The note under a small picture's title says it is shown at its real size only while it is: Zoom enlarges it.
  const note = Effect.promise(() =>
    tab
      .locator('[data-review-small]')
      .filter({ visible: true })
      .first()
      .innerText()
      .then(text => text.trim()),
  )
  yield* next('A small card')
  const small = yield* note
  yield* press('[data-review-zoom]')
  yield* until('[data-review-drawn]')
  const zoomed = yield* note
  yield* each('enlarged')

  return { faults, widths: sweep.length, pageErrors, notes: { small, zoomed } }
})

describe('web: the bar under a review picture', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'nothing in it overlaps or is cut, in a desktop window from 768 px up',
      () =>
        Effect.gen(function* () {
          const { faults, widths, pageErrors, notes } = yield* walk(desktop, { from: windowBreak, to: widest })
          assert.deepStrictEqual(faults.slice(0, 20), [], `${String(faults.length)} faults over ${String(widths)} widths`)
          assert.deepStrictEqual(notes, {
            small: 'Small picture: 320 × 200 px, shown at its real size.',
            zoomed: 'Small picture: 320 × 200 px.',
          })
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // A dev server, its page, seven states measured at about 120 widths each.
      240_000,
    )

    it.effect(
      'nothing in it overlaps or is cut, on a phone from 390 to 767 px',
      () =>
        Effect.gen(function* () {
          const { faults, widths, pageErrors, notes } = yield* walk(phone, { from: phone.width, to: windowBreak - 1 })
          assert.deepStrictEqual(faults.slice(0, 20), [], `${String(faults.length)} faults over ${String(widths)} widths`)
          assert.deepStrictEqual(notes, {
            small: 'Small picture: 320 × 200 px, shown at its real size.',
            zoomed: 'Small picture: 320 × 200 px.',
          })
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // A dev server, its page, six states measured at about 40 widths each.
      180_000,
    )
  })
})
