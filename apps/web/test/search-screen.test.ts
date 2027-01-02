// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { Effect, Option, Queue, type Schema } from 'effect'
import { TestClock } from 'effect/testing'
import type { PhoneBar } from '../src/web/shell/phone-places.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { SearchPins } from '../src/web/views/search-pins.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, shellRegistry, until, untilDrawn } from './fixtures/shell-root.ts'

/**
 * The phone's Search screen (`web.searchOpensIn: 'screen'`): one screen in the work area above the phone's bar, which
 * stays visible and pressable; tiles over category chips that follow the scroll and scroll their group into view; the
 * palette's own results once text is typed, growing up from the field: first result as a large card, Ask row on top. The
 * `palette` value keeps the plain list.
 */

const extraKinds = [
  { id: 'vcs', title: 'VCS', plugin: 'workspace', category: 'code', icon: iconMasks.threads, description: 'History and branches.' },
  { id: 'usage', title: 'Usage', plugin: 'usage', category: 'system', icon: iconMasks.clock, description: 'Cost and limits.' },
  { id: 'projects', title: 'Projects', plugin: 'workspace', category: 'work', icon: iconMasks.home, description: 'Projects and their threads.' },
] as const

/** A phone shell with the Search setting asked for and view kinds registered as tiles. */
const boot = (options: { readonly phone?: boolean; readonly search?: 'palette' | 'screen'; readonly bar?: PhoneBar } = {}) =>
  Effect.gen(function* () {
    const disposes: Array<() => void> = []
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const dispose of disposes) dispose()
      }),
    )
    const registry = shellRegistry()
    for (const kind of extraKinds) {
      registry.registerKind({ ...kind, multiple: false, body: () => new Promise(() => undefined) })
      disposes.push(pageRegistry.registerKind({ ...kind, multiple: false, body: () => new Promise(() => undefined) }))
    }
    const page = yield* bootShell({ registry })
    yield* appeared(page.element, '#thread-title')
    page.root.send(
      ShellMessage.ReceivedPhoneBar({
        phoneBar: options.bar === undefined ? Option.none() : Option.some(options.bar),
        search: options.search ?? 'screen',
      }),
    )
    page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: options.phone ?? true }) }))
    if (options.phone ?? true) yield* appeared(page.element, '#phone-nav')

    return page
  })

type Page = { readonly element: HTMLElement }

/** Opens Search from its place in the phone bar, as a finger does. */
const openFromPlace = (page: Page) => {
  const search = page.element.querySelector<HTMLButtonElement>('#phone-nav-search')
  assert.isNotNull(search, 'the phone bar has its Search place')
  if (search === null) return
  search.focus()
  search.click()
}

/** A person waits for an element to hold the focus; `focusin` fires on the change, never a timer. */
const focusedOn = (id: string) =>
  Effect.callback<void>(resume => {
    const check = () => {
      if (document.activeElement?.id === id) resume(Effect.void)
    }
    document.addEventListener('focusin', check)
    check()
    return Effect.sync(() => document.removeEventListener('focusin', check))
  })

/** Waits for any element to hold the focus: the screen itself or one of its chips when it opens. */
const focusedInDialog = () =>
  Effect.callback<void>(resume => {
    const check = () => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Search"]')
      const active = document.activeElement
      const onChip = active instanceof HTMLElement && active.getAttribute('data-search-category') !== null
      if (active !== null && (active === dialog || onChip)) resume(Effect.void)
    }
    document.addEventListener('focusin', check)
    check()
    return Effect.sync(() => document.removeEventListener('focusin', check))
  })

const afterFrames = (count = 2) =>
  Effect.promise(
    () =>
      new Promise<void>(resolve => {
        const step = (left: number) => {
          if (left <= 0) resolve()
          else requestAnimationFrame(() => step(left - 1))
        }
        step(count)
      }),
  )

const type = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
}

const press = (target: EventTarget, key: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

/** Types into the Search field and lets the palette's scoped read settle. */
const search = (page: Page, value: string) =>
  Effect.gen(function* () {
    // The palette body is a chunk of its own: the screen is there before its field is.
    const input = yield* appeared(page.element, '#palette-input')
    assert.instanceOf(input, HTMLInputElement)
    if (!(input instanceof HTMLInputElement)) return
    input.focus()
    type(input, value)
    yield* TestClock.adjust('200 millis')
  })

describe('the phone Search screen', () => {
  it.effect("1 · phone + 'screen' opens in the work area with the phone bar visible and pressable", () =>
    Effect.gen(function* () {
      const page = yield* boot({ bar: { places: ['projects', 'search'] } })
      openFromPlace(page)
      const screen = yield* appeared(page.element, '#search-screen')
      const dialog = page.element.querySelector('[role="dialog"][aria-label="Search"]')
      assert.isNotNull(dialog, 'the screen is a dialog labelled Search')
      assert.isNull(page.element.querySelector('#palette'), 'the palette sheet is not drawn')
      assert.isNull(page.element.querySelector('#palette-layer'), 'no palette layer is drawn')
      assert.strictEqual(page.element.querySelector('#phone-nav-search')?.getAttribute('aria-current'), 'page')

      // The screen is in the page, not a fixed top-layer dialog; what it covers is inert, the bar is not.
      const portal = page.element.querySelector('[data-search-screen] dialog')
      assert.isNotNull(portal)
      assert.isFalse(portal?.hasAttribute('popover') ?? true, 'not a top-layer popover dialog')
      assert.isTrue(page.element.querySelector('#thread-view')?.hasAttribute('inert') ?? false, 'the work area behind is inert')
      assert.strictEqual(page.element.querySelector('#thread-view')?.getAttribute('aria-hidden'), 'true')
      const bar = page.element.querySelector('#phone-nav')
      assert.isNotNull(bar, 'the phone bar stays drawn')
      assert.isNull(bar?.closest('[inert]'), 'the phone bar is not inert')
      assert.isNull(bar?.closest('[aria-hidden="true"]'), 'the phone bar is not hidden from assistive tools')

      // Pressing another place goes there and closes the screen.
      page.element.querySelector<HTMLButtonElement>('#phone-nav-projects')?.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)
      yield* untilDrawn(page.element, () => Object.values(page.model().panels.layout.panels).some(panel => panel.kind === 'projects'))

      // Pressing Search again closes it too.
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      page.element.querySelector<HTMLButtonElement>('#phone-nav-search')?.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)
      assert.isNotNull(screen)
    }).pipe(Effect.scoped),
  )

  it.effect('2 · opening focuses the screen itself, never the field (no keyboard until a tap)', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* appeared(page.element, '#palette-input')
      yield* focusedInDialog()
      yield* afterFrames(3)
      assert.notStrictEqual(document.activeElement?.id, 'palette-input', 'the field is not focused on open')
      const dialog = page.element.querySelector('[role="dialog"][aria-label="Search"]')
      const active = document.activeElement
      assert.isTrue(
        active === dialog || (active instanceof HTMLElement && active.getAttribute('data-search-category') !== null),
        'the focus lands on the screen or a chip',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('desktop keeps the palette and a phone with the default `palette` value keeps the palette sheet', () =>
    Effect.gen(function* () {
      const desktop = yield* boot({ phone: false, search: 'screen' })
      desktop.root.send(ShellMessage.OpenedPalette({ from: 'phone-nav-search' }))
      yield* appeared(desktop.element, '#palette[role="dialog"]')
      assert.isNull(desktop.element.querySelector('#search-screen'), 'no Search screen at desktop width')

      const phone = yield* boot({ phone: true, search: 'palette' })
      const searchPlace = phone.element.querySelector<HTMLButtonElement>('#phone-nav-search')
      assert.isNotNull(searchPlace)
      searchPlace?.click()
      yield* appeared(phone.element, '#palette[role="dialog"]')
      assert.isNull(phone.element.querySelector('#search-screen'), 'no Search screen with the palette setting')
    }).pipe(Effect.scoped),
  )

  it.effect('3 · category chips follow the scroll, only groups with tiles get one, and a tap scrolls its group', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* appeared(page.element, '[data-wb-tile="vcs"]')
      yield* appeared(page.element, '[data-wb-tile="usage"]')
      yield* appeared(page.element, '[data-search-category="pinned"]')

      // Only groups with tiles get a chip; none of them is a filter toggle.
      const chips = [...page.element.querySelectorAll<HTMLButtonElement>('[data-search-category]')]
      assert.isNotEmpty(chips)
      for (const chip of chips) {
        const id = chip.getAttribute('data-search-category')
        assert.isNotNull(page.element.querySelector(`[data-wb-tile-group="${id}"]`), `group ${id} has tiles`)
        assert.isNull(chip.getAttribute('aria-pressed'), 'category chips are not filter toggles')
      }
      assert.isNull(page.element.querySelector('[data-search-category="agents"]'), 'no chip without tiles')
      // Every group is in one scrolling list; the first in view on opening is Pinned.
      assert.strictEqual(page.element.querySelector('[data-search-category="pinned"]')?.getAttribute('aria-current'), 'true')
      assert.isNull(page.element.querySelector('[data-search-category="code"]')?.getAttribute('aria-current'))

      const scroller = page.element.querySelector<HTMLElement>('[data-search-tiles-scroll]')
      assert.isNotNull(scroller)
      if (scroller === null) return
      const groups = [...scroller.querySelectorAll<HTMLElement>('[data-wb-tile-group]')]
      const topOf = (id: string | null) => (id === 'pinned' ? 0 : id === 'work' ? 150 : id === 'code' ? 300 : id === 'system' ? 600 : 0)
      for (const group of groups) Object.defineProperty(group, 'offsetTop', { configurable: true, value: topOf(group.getAttribute('data-wb-tile-group')) })
      const calls: Array<ScrollToOptions> = []
      Object.defineProperty(scroller, 'scrollTo', {
        configurable: true,
        value: (options: ScrollToOptions) => {
          calls.push(options)
          scroller.scrollTop = options.top ?? 0
          scroller.dispatchEvent(new Event('scroll'))
        },
      })

      // Tapping a chip scrolls its group to the top (smooth by default), and the chip of the group in view becomes current.
      page.element.querySelector<HTMLButtonElement>('[data-search-category="code"]')?.click()
      yield* until(
        page.element,
        () => calls.length === 1 && page.element.querySelector('[data-search-category="code"]')?.getAttribute('aria-current') === 'true',
      )
      assert.strictEqual(calls[0]?.top, 300)
      assert.strictEqual(calls[0]?.behavior, 'smooth')
      assert.isNull(page.element.querySelector('[data-search-category="pinned"]')?.getAttribute('aria-current'))

      // Scrolling follows the chip.
      scroller.scrollTop = 600
      scroller.dispatchEvent(new Event('scroll'))
      yield* until(page.element, () => page.element.querySelector('[data-search-category="system"]')?.getAttribute('aria-current') === 'true')
      assert.isNull(page.element.querySelector('[data-search-category="code"]')?.getAttribute('aria-current'))

      // A reduced-motion preference jumps instead of animating.
      const original = globalThis.matchMedia
      Object.defineProperty(globalThis, 'matchMedia', {
        configurable: true,
        writable: true,
        value: () => ({ matches: true, media: '(prefers-reduced-motion: reduce)', addListener: () => undefined, removeListener: () => undefined }),
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: original })
        }),
      )
      calls.length = 0
      page.element.querySelector<HTMLButtonElement>('[data-search-category="pinned"]')?.click()
      yield* until(page.element, () => calls.length === 1)
      assert.strictEqual(calls[0]?.behavior, 'auto')
      assert.strictEqual(calls[0]?.top, 0)
    }).pipe(Effect.scoped),
  )

  it.effect('4 · the card primary says Open for a view and Run for a command, and Pin/Unpin as before', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'vcs')
      const card = yield* appeared(page.element, '[data-palette-card]')
      const option = card.querySelector('[role="option"]')
      assert.isNotNull(option)
      const primary = page.element.querySelector<HTMLButtonElement>('#palette-card-primary')
      assert.isNotNull(primary)
      assert.strictEqual(primary?.textContent, 'Open')
      assert.strictEqual(primary?.getAttribute('data-palette-card-action'), 'Open')
      // The action row sits outside the option, in a group named after the row.
      assert.isNull(primary?.closest('[role="option"]'))
      const actions = primary?.closest('[role="group"]')
      assert.isNotNull(actions)
      assert.include(actions?.getAttribute('aria-label') ?? '', 'VCS')
      assert.isTrue(actions !== option && actions?.contains(option) === false)
      const pin = page.element.querySelector<HTMLButtonElement>('#palette-card-pin')
      assert.isNotNull(pin)
      assert.strictEqual(pin?.textContent, 'Pin to the top')
      pin?.click()
      yield* until(page.element, () => page.element.querySelector('#palette-card-pin')?.textContent === 'Unpin')
      assert.isNotNull(page.element.querySelector('#search-screen'), 'the screen stays open on Pin')
      // Opening the result closes the screen.
      page.element.querySelector<HTMLButtonElement>('#palette-card-primary')?.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)

      const command = yield* boot()
      openFromPlace(command)
      yield* appeared(command.element, '#search-screen')
      yield* search(command, 'new thread')
      const commandCard = yield* appeared(command.element, '[data-palette-card]')
      assert.include(commandCard.textContent ?? '', 'New thread')
      assert.strictEqual(command.element.querySelector('#palette-card-primary')?.textContent, 'Run')
    }).pipe(Effect.scoped),
  )

  it.effect('5 · typed results have one "Ask the agent" row that runs the palette ask, and nothing matches adds none', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'vcs')
      yield* appeared(page.element, '#palette-list')
      const ask = yield* appeared(page.element, '#palette-ask-row')
      assert.strictEqual(ask.textContent?.trim().endsWith('Ask the agent about “vcs”'), true)
      assert.isNull(ask.closest('#palette-list'), 'the Ask row is not inside the results listbox')
      if (ask instanceof HTMLButtonElement) ask.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)
      const current = page.model().threads[page.model().currentPanel]
      assert.strictEqual(current?.threadView.draft, 'vcs', 'the ask message drafts the text in the new thread')

      const empty = yield* boot()
      openFromPlace(empty)
      yield* appeared(empty.element, '#search-screen')
      yield* search(empty, 'zzzz-nothing-matches')
      yield* appeared(empty.element, '#palette-empty')
      assert.isNull(empty.element.querySelector('#palette-ask-row'), 'no second Ask row when nothing matches')
    }).pipe(Effect.scoped),
  )

  it.effect('one hand: the filters stand between the list and the field, and the up arrow climbs from the best result', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      const follows = (first: string, second: string) => {
        const [before, after] = [page.element.querySelector(first), page.element.querySelector(second)]
        return before !== null && after !== null && (before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      }
      yield* appeared(page.element, '#search-screen [data-search-category="code"]')
      assert.isTrue(follows('[data-search-tiles-scroll]', '[data-search-category]'), 'the categories come after the tiles')
      assert.isTrue(follows('[data-search-category]', '#palette-input'), 'and before the field')

      yield* search(page, 'new')
      yield* appeared(page.element, '[data-palette-card]')
      assert.isTrue(follows('#palette-ask-row', '#palette-list'), 'Ask stands over the results')
      assert.isTrue(follows('#palette-list', '[data-palette-scope-chip]'), 'the scopes come after the results')
      const options = () => [...page.element.querySelectorAll('#palette-list [role="option"]')]
      const chosen = () => options().findIndex(option => option.getAttribute('aria-selected') === 'true')
      assert.isAbove(options().length, 1)
      assert.strictEqual(chosen(), 0, 'the best result is chosen')
      const input = page.element.querySelector('#palette-input') ?? page.element
      press(input, 'ArrowUp')
      yield* until(page.element, () => chosen() === 1)
      press(input, 'ArrowDown')
      yield* until(page.element, () => chosen() === 0)
    }).pipe(Effect.scoped),
  )

  it.effect('6 · the X shows with text or focus, clears first, then closes an empty field', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* appeared(page.element, '#palette-input')
      yield* focusedInDialog()
      assert.isNull(page.element.querySelector('#search-screen-close'), 'no X with an empty, unfocused field')

      const input = page.element.querySelector<HTMLInputElement>('#palette-input')
      assert.isNotNull(input)
      input?.focus()
      const closeEmpty = yield* appeared(page.element, '#search-screen-close')
      assert.strictEqual(closeEmpty.getAttribute('aria-label'), 'Close')
      if (closeEmpty instanceof HTMLButtonElement) closeEmpty.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)

      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'vcs')
      const clear = yield* appeared(page.element, '#search-screen-close')
      assert.strictEqual(clear.getAttribute('aria-label'), 'Clear')
      if (clear instanceof HTMLButtonElement) clear.click()
      yield* until(page.element, () => page.element.querySelector<HTMLInputElement>('#palette-input')?.value === '')
      assert.isNotNull(page.element.querySelector('#search-screen'), 'Clear keeps the screen open')
      yield* until(page.element, () => page.element.querySelector('#search-screen-close')?.getAttribute('aria-label') === 'Close')
      const closeAgain = page.element.querySelector('#search-screen-close')
      assert.strictEqual(closeAgain?.getAttribute('aria-label'), 'Close')
      if (closeAgain instanceof HTMLButtonElement) closeAgain.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)
    }).pipe(Effect.scoped),
  )

  it.effect('10 · scope chips are plain toggle buttons with aria-pressed', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'vcs')
      yield* appeared(page.element, '[data-palette-card]')
      const everything = page.element.querySelector<HTMLButtonElement>('[data-palette-scope-chip=""]')
      const commands = [...page.element.querySelectorAll<HTMLButtonElement>('[data-palette-scope-chip]')].find(button => button.textContent === 'Commands')
      assert.isNotNull(everything)
      assert.isNotNull(commands)
      assert.strictEqual(everything?.getAttribute('aria-pressed'), 'true')
      assert.strictEqual(commands?.getAttribute('aria-pressed'), 'false')
      assert.isNull(everything?.getAttribute('role'))
      assert.isNull(page.element.querySelector('[data-palette-screen] [role="tablist"]'))
      commands?.click()
      yield* until(page.element, () => page.element.querySelector('[data-palette-scope-chip=""]')?.getAttribute('aria-pressed') === 'false')
      assert.strictEqual(commands?.getAttribute('aria-pressed'), 'true')
    }).pipe(Effect.scoped),
  )

  it.effect('an answer that arrives after Search was opened again leaves the screen open', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      page.root.send(ShellMessage.PaletteAnswered({ state: '' }))
      yield* afterFrames()
      assert.isTrue(page.model().palette.open, 'the answer does not close a palette opened after the ask')
      assert.isNotNull(page.element.querySelector('#search-screen'), 'the screen stays drawn')
    }).pipe(Effect.scoped),
  )

  it.effect('Escape closes a tile’s sheet before the screen, then the screen, and the focus returns to Search', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* appeared(page.element, '#palette-input')
      yield* focusedInDialog()
      const tile = yield* appeared(page.element, '[data-wb-tile="vcs"]')
      tile.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }))
      yield* appeared(page.element, '[data-wb-tile-sheet="vcs"]')
      // First Escape: the tile's sheet goes, the screen stays.
      press(page.element.querySelector('[data-wb-tile-sheet="vcs"]') ?? document.activeElement ?? page.element, 'Escape')
      yield* until(page.element, () => page.element.querySelector('[data-wb-tile-sheet="vcs"]') === null)
      assert.isNotNull(page.element.querySelector('#search-screen'), 'the screen is still open after the sheet closed')
      assert.isTrue(page.model().palette.open, 'the palette state stays open')
      // Second Escape: the screen closes and the focus lands back on its place in the bar.
      const input = page.element.querySelector<HTMLInputElement>('#palette-input')
      assert.isNotNull(input)
      input?.focus()
      press(input ?? page.element, 'Escape')
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      assert.isFalse(page.model().palette.open)
      yield* focusedOn('phone-nav-search')
      assert.strictEqual(document.activeElement?.id, 'phone-nav-search', 'the focus returns to the Search place')

      // X closes too, and returns the focus there as well.
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      const field = yield* appeared(page.element, '#palette-input')
      if (field instanceof HTMLInputElement) field.focus()
      const close = yield* appeared(page.element, '#search-screen-close')
      assert.isTrue(close instanceof HTMLButtonElement, 'the X is a button')
      if (close instanceof HTMLButtonElement) close.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      yield* focusedOn('phone-nav-search')
      assert.strictEqual(document.activeElement?.id, 'phone-nav-search')
    }).pipe(Effect.scoped),
  )

  it.effect('the Open section is one folded “N open pages” row that unfolds today’s rows in place, folded on the next visit', () =>
    Effect.gen(function* () {
      const page = yield* boot()
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'vcs', params: {} }) }))
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'usage', params: {} }) }))
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* appeared(page.element, '[data-palette-tiles]')
      const foldOf = () => page.element.querySelector<HTMLDetailsElement>('details[data-wb-open-fold]')
      yield* until(page.element, () => foldOf() !== null)
      const fold = foldOf()
      const rows = [...(fold?.querySelectorAll('[role="menu"][aria-label="Open"] [data-wb-tab-list-item]') ?? [])]
      assert.isAbove(rows.length, 1)
      assert.strictEqual(fold?.querySelector('summary')?.textContent, `${rows.length} open pages`)
      assert.isFalse(fold?.open, 'folded by default')
      fold?.querySelector('summary')?.click()
      yield* until(page.element, () => foldOf()?.open === true)

      // Closed and opened again: one folded row again.
      page.element.querySelector<HTMLButtonElement>('#phone-nav-search')?.click()
      yield* until(page.element, () => page.element.querySelector('#search-screen') === null)
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* until(page.element, () => foldOf() !== null)
      assert.isFalse(foldOf()?.open)
    }).pipe(Effect.scoped),
  )

  it.effect('a command is pinned from the results, leads the screen at rest over the tiles, and is unpinned there', () =>
    Effect.gen(function* () {
      const saved = yield* Queue.unbounded<Schema.Json>()
      const settings = pageSettings.of()
      yield* Effect.acquireRelease(
        Effect.sync(() => pageSettings.provide({ ...settings, setInstallation: ({ value }) => Queue.offer(saved, value).pipe(Effect.asVoid) })),
        () => Effect.sync(() => pageSettings.provide(settings)),
      )
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'new thread')
      const pin = yield* appeared(page.element, '#palette-card-pin')
      assert.strictEqual(pin.textContent, 'Pin to the top')
      if (pin instanceof HTMLButtonElement) pin.click()
      yield* until(page.element, () => page.element.querySelector('#palette-card-pin')?.textContent === 'Unpin')
      assert.isNotNull(page.element.querySelector('#search-screen'), 'the screen stays open on Pin')

      yield* search(page, '')
      const pinned = yield* appeared(page.element, '#palette-pinned')
      assert.include(pinned.textContent ?? '', 'New thread')
      assert.isNotNull(page.element.querySelector('[data-search-category]'), 'the tiles stay under the pinned rows')
      const unpin = pinned.querySelector<HTMLButtonElement>('[data-palette-pin]')
      assert.match(unpin?.getAttribute('aria-label') ?? '', /^Unpin: /u)
      unpin?.click()
      yield* until(page.element, () => page.element.querySelector('#palette-pinned') === null)
      // Each press writes the setting.
      assert.lengthOf(SearchPins.of(yield* Queue.take(saved)), 1)
      assert.deepStrictEqual(yield* Queue.take(saved), [])
    }).pipe(Effect.scoped),
  )

  it.effect('dropping the first pinned result below the second saves their order without opening either', () =>
    Effect.gen(function* () {
      const saved = yield* Queue.unbounded<Schema.Json>()
      const settings = pageSettings.of()
      yield* Effect.acquireRelease(
        Effect.sync(() => pageSettings.provide({ ...settings, setInstallation: ({ value }) => Queue.offer(saved, value).pipe(Effect.asVoid) })),
        () => Effect.sync(() => pageSettings.provide(settings)),
      )
      const page = yield* boot()
      const first = { key: 'action:thread.new', label: 'New thread', command: { id: 'page.thread.new', input: {} } }
      const second = { key: 'action:settings.open', label: 'Open settings', command: { id: 'page.settings.open', input: {} } }
      page.root.send(ShellMessage.ReceivedSearchPins({ pins: [first, second] }))
      openFromPlace(page)
      const list = yield* appeared(page.element, '#palette-pinned')
      const rows = list.querySelectorAll('[data-pin-row][draggable="true"]')
      assert.lengthOf(rows, 2)
      const transfer = new DataTransfer()
      const drag = (target: Element, type: string) => {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, clientY: 40 })
        // happy-dom drops the transfer passed to the constructor.
        Object.defineProperty(event, 'dataTransfer', { value: transfer })
        target.dispatchEvent(event)
      }
      drag(rows.item(0), 'dragstart')
      drag(rows.item(1), 'dragover')
      drag(rows.item(1), 'drop')
      assert.deepStrictEqual(SearchPins.of(yield* Queue.take(saved)), [second, first])
      assert.isNotNull(page.element.querySelector('#search-screen'))
    }).pipe(Effect.scoped),
  )

  it.effect('a pin the server refuses is taken back, and the page says so', () =>
    Effect.gen(function* () {
      // The scene answers no `config.set`.
      const page = yield* boot()
      openFromPlace(page)
      yield* appeared(page.element, '#search-screen')
      yield* search(page, 'new thread')
      const pin = yield* appeared(page.element, '#palette-card-pin')
      if (pin instanceof HTMLButtonElement) pin.click()
      yield* until(document.body, () => (document.body.textContent ?? '').includes('The pinned results were not saved'))
      yield* until(page.element, () => page.element.querySelector('#palette-card-pin')?.textContent === 'Pin to the top')
      assert.deepStrictEqual(page.model().searchPins, [])
    }).pipe(Effect.scoped),
  )
})
