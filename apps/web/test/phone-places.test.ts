// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option } from 'effect'
import { decodePhoneBar, PhonePlaces, resolvePhonePlaces, type PhoneBar } from '../src/web/shell/phone-places.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, shellRegistry, untilDrawn } from './fixtures/shell-root.ts'

const everyone = () => true
const bar = (places: ReadonlyArray<string>, extra: Partial<PhoneBar> = {}): PhoneBar => ({ places: [...places], ...extra })

describe('the phone bar’s resolved places', () => {
  it('names no place when unset: the page draws the bar its plugins declare', () => {
    assert.deepStrictEqual(resolvePhonePlaces(undefined, { known: everyone, guest: false }), [])
    assert.deepStrictEqual(resolvePhonePlaces(undefined, { known: everyone, guest: true }), [])
  })

  it('leaves out a panel kind nobody registered', () => {
    const places = resolvePhonePlaces(bar(['threads', 'ghost', 'search']), { known: kind => kind !== 'ghost', guest: false })
    assert.deepStrictEqual(
      places.map(place => place.place),
      ['threads', 'search'],
    )
  })

  it('leaves Inbox and New out for a guest', () => {
    const places = resolvePhonePlaces(bar(['threads', 'inbox', 'new', 'projects', 'search']), { known: everyone, guest: true })
    assert.deepStrictEqual(
      places.map(place => place.place),
      ['threads', 'projects', 'search'],
    )
  })

  it('names no place when fewer than two are left', () => {
    const unknown = resolvePhonePlaces(bar(['threads', 'ghost']), { known: kind => kind !== 'ghost', guest: false })
    assert.deepStrictEqual(unknown, [])
    assert.deepStrictEqual(resolvePhonePlaces(bar(['threads', 'threads']), { known: everyone, guest: false }), [])
  })

  it('resolves a replacement inbox and drops the alias when none is contributed', () => {
    const configured = bar(['inbox', 'threads', 'more'])
    const options = { known: everyone, guest: false }
    assert.deepStrictEqual(
      resolvePhonePlaces(configured, options).map(place => place.place),
      ['threads', 'more'],
    )
    const first = resolvePhonePlaces(configured, { ...options, inbox: 'my-notices' })[0]
    assert.strictEqual(first?.panel, 'my-notices')
    assert.strictEqual(first?.badge, 'my-notices')
  })

  it('treats inbox as the notifications kind and keeps the first of duplicates', () => {
    const aliased = resolvePhonePlaces(bar(['inbox', 'notification-inbox', 'search']), { known: everyone, inbox: 'notification-inbox', guest: false })
    assert.deepStrictEqual(
      aliased.map(place => place.place),
      ['inbox', 'search'],
    )
    assert.strictEqual(aliased[0]?.panel, 'notification-inbox')
    const direct = resolvePhonePlaces(bar(['notification-inbox', 'inbox', 'search']), { known: everyone, inbox: 'notification-inbox', guest: false })
    assert.deepStrictEqual(
      direct.map(place => place.place),
      ['notification-inbox', 'search'],
    )
    assert.strictEqual(direct[0]?.id, 'phone-nav-notification-inbox')
  })

  it('marks a place current through the kinds its current entry lists', () => {
    const places = resolvePhonePlaces(bar(['threads', 'search'], { current: { threads: ['thread'] } }), {
      known: everyone,
      inbox: 'notification-inbox',
      guest: false,
    })
    assert.deepStrictEqual(places.find(place => place.place === 'threads')?.current, ['thread'])
    assert.deepStrictEqual(places.find(place => place.place === 'search')?.current, [])
  })

  it('shows the badge its badges entry names, else its own kind’s', () => {
    const places = resolvePhonePlaces(bar(['threads', 'inbox'], { badges: { threads: 'notification-inbox', inbox: 'threads' } }), {
      known: everyone,
      inbox: 'notification-inbox',
      guest: false,
    })
    assert.strictEqual(places.find(place => place.place === 'threads')?.badge, 'notification-inbox')
    assert.strictEqual(places.find(place => place.place === 'inbox')?.badge, 'threads')
  })

  it('keys a declared badge apart from a kind id and reads only declared ones', () => {
    const declared = { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } as const
    const configured = bar(['threads', 'inbox'], { badges: { threads: declared, inbox: 'threads' } })
    const places = resolvePhonePlaces(configured, { known: everyone, inbox: 'notification-inbox', guest: false })

    assert.strictEqual(places.find(place => place.place === 'threads')?.badge, 'phone:threads')
    assert.strictEqual(places.find(place => place.place === 'inbox')?.badge, 'threads')
    assert.deepStrictEqual(PhonePlaces.badgeSources(configured, places), [{ kind: 'phone:threads', badge: declared }])
    assert.deepStrictEqual(
      PhonePlaces.badgeSources(undefined, resolvePhonePlaces(undefined, { known: everyone, inbox: 'notification-inbox', guest: false })),
      [],
    )
    const kindsOnly = bar(['threads'], { badges: { threads: 'notification-inbox' } })
    assert.deepStrictEqual(PhonePlaces.badgeSources(kindsOnly, resolvePhonePlaces(kindsOnly, { known: everyone, guest: false })), [])
  })

  it('carries a declared badge tone and a per-place icon on the resolved place', () => {
    const declared = { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch', tone: 'attention' } as const
    const configured = bar(['threads', 'new', 'projects', 'search'], {
      badges: { threads: declared },
      icons: { new: 'plus', projects: 'grid' },
    })
    const places = resolvePhonePlaces(configured, { known: everyone, guest: false })

    assert.strictEqual(places.find(place => place.place === 'threads')?.tone, 'attention')
    assert.strictEqual(places.find(place => place.place === 'new')?.icon, 'plus')
    assert.strictEqual(places.find(place => place.place === 'projects')?.icon, 'grid')
    assert.isUndefined(places.find(place => place.place === 'search')?.icon)
    // The count reader is still handed a plain PanelBadge whose own tone stays in the three it knows.
    assert.deepStrictEqual(PhonePlaces.badgeSources(configured, places), [
      { kind: 'phone:threads', badge: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } },
    ])
  })

  it('decodes a set bar and refuses a malformed value as unset', () => {
    const declared = { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' }
    const decoded = decodePhoneBar({
      places: ['threads', 'new', 'projects', 'search'],
      badges: { threads: declared },
      current: { threads: ['thread'] },
      hides: 'scroll',
    })
    assert.isTrue(Option.isSome(decoded))
    assert.deepStrictEqual(Option.getOrThrow(decoded).badges, { threads: declared })
    assert.isTrue(Option.isNone(decodePhoneBar({ places: ['threads'] })))
    assert.isTrue(Option.isNone(decodePhoneBar({ places: ['threads', 'search'], badges: { threads: { field: 'needsYou' } } })))
    assert.isTrue(Option.isNone(decodePhoneBar(undefined)))

    const styled = {
      places: ['threads', 'new', 'projects', 'search'],
      badges: { threads: { ...declared, tone: 'attention' } },
      icons: { new: 'plus', projects: 'grid' },
      current: { threads: ['thread'] },
      hides: 'scroll',
    } as const
    assert.deepStrictEqual(Option.getOrThrow(decodePhoneBar(styled)), styled)
    assert.isTrue(Option.isNone(decodePhoneBar({ places: ['threads', 'search'], badges: { threads: { ...declared, tone: 'loud' } } })))
    assert.isTrue(Option.isNone(decodePhoneBar({ places: ['threads', 'search'], icons: { new: 1 } })))
  })
})

const bootConfigured = (phoneBar: PhoneBar, participant = 'local') =>
  Effect.gen(function* () {
    const previous = viewer.participant
    yield* Effect.addFinalizer(() => Effect.sync(() => (viewer.participant = previous)))
    viewer.participant = Option.fromUndefinedOr(participant)
    const registry = shellRegistry()
    registry.registerKind({
      id: 'notification-inbox',
      inbox: true,
      title: 'Notifications',
      plugin: 'inbox',
      multiple: false,
      body: () => new Promise(() => undefined),
    })
    registry.registerKind({ id: 'projects', title: 'Projects', plugin: 'projects', multiple: false, body: () => new Promise(() => undefined) })
    const page = yield* bootShell({ registry })
    page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
    page.root.send(ShellMessage.ReceivedPhoneBar({ phoneBar: Option.some(phoneBar), search: 'palette' }))
    yield* appeared(page.element, '#phone-nav')

    return page
  })

/** happy-dom's window is desktop-wide: the layout's own breakpoint query must keep the shell on its phone. */
const onPhone = Effect.gen(function* () {
  const original = globalThis.matchMedia
  Object.defineProperty(globalThis, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query === '(max-width: 767px)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }),
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: original })
    }),
  )
})

const itemIds = (element: Element) => [...element.querySelectorAll('#phone-nav [data-phone-nav-item]')].map(node => node.getAttribute('data-phone-nav-item'))

describe('the phone bar drawn from web.phoneBar', () => {
  it.effect('draws the configured places in order, with New as a bar item and the scroll hide mode', () =>
    Effect.gen(function* () {
      const page = yield* bootConfigured({
        places: ['threads', 'new', 'projects', 'search'],
        badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } },
        current: { threads: ['thread'] },
        hides: 'scroll',
      })
      yield* untilDrawn(page.element, () => itemIds(page.element).length === 4)
      assert.deepStrictEqual(itemIds(page.element), ['phone-nav-threads', 'phone-nav-new', 'phone-nav-projects', 'phone-nav-search'])
      assert.lengthOf(page.element.querySelectorAll('#phone-nav-new'), 1, 'New is the bar item, not a second corner button')
      assert.strictEqual(page.element.querySelector('#phone-nav')?.getAttribute('data-phone-bar-hides'), 'scroll')
      assert.include(page.element.querySelector('#phone-nav-projects')?.textContent ?? '', 'Projects')
    }).pipe(Effect.scoped),
  )

  it.effect('draws a declared badge’s count under its phone:<place> key', () =>
    Effect.gen(function* () {
      const page = yield* bootConfigured({
        places: ['threads', 'new', 'projects', 'search'],
        badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } },
      })
      yield* untilDrawn(page.element, () => itemIds(page.element).length === 4)
      page.root.send(ShellMessage.ReceivedBadge({ kind: 'phone:threads', count: 3, tone: 'accent' }))
      yield* untilDrawn(page.element, () => page.element.querySelector('#phone-nav-threads')?.getAttribute('aria-label') === 'Threads, 3 waiting')
      assert.strictEqual(page.element.querySelector('#phone-nav-threads [data-tone]')?.textContent, '3')
      assert.strictEqual(page.element.querySelector('#phone-nav-threads [data-tone]')?.getAttribute('data-tone'), 'accent', 'today’s tone stays')
    }).pipe(Effect.scoped),
  )

  it.effect('draws a declared attention tone on the bar badge and the configured icon for New and Projects', () =>
    Effect.gen(function* () {
      const page = yield* bootConfigured({
        places: ['threads', 'new', 'projects', 'search'],
        badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch', tone: 'attention' } },
        icons: { new: 'plus', projects: 'grid' },
      })
      yield* untilDrawn(page.element, () => itemIds(page.element).length === 4)
      page.root.send(ShellMessage.ReceivedBadge({ kind: 'phone:threads', count: 3, tone: 'accent' }))
      yield* untilDrawn(page.element, () => page.element.querySelector('#phone-nav-threads')?.getAttribute('aria-label') === 'Threads, 3 waiting')
      assert.strictEqual(page.element.querySelector('#phone-nav-threads [data-tone]')?.getAttribute('data-tone'), 'attention')
      const drawsMask = (selector: string, mask: string) =>
        [...page.element.querySelectorAll(`${selector} *`)].some(node => mask.split(/\s+/u).every(name => node.classList.contains(name)))
      assert.isTrue(drawsMask('#phone-nav-new', iconMasks.plus), 'New draws a plus')
      assert.isTrue(drawsMask('#phone-nav-projects', iconMasks.grid), 'Projects draws a 2 by 2 grid')
    }).pipe(Effect.scoped),
  )

  it.effect('leaves Inbox and New out for a guest, with no corner button either', () =>
    Effect.gen(function* () {
      const page = yield* bootConfigured({ places: ['threads', 'inbox', 'new', 'projects', 'search'] }, 'guest:inv_1:1')
      yield* untilDrawn(page.element, () => itemIds(page.element).length === 3)
      assert.deepStrictEqual(itemIds(page.element), ['phone-nav-threads', 'phone-nav-projects', 'phone-nav-search'])
      assert.isNull(page.element.querySelector('#phone-nav-new'))
      assert.isNull(page.element.querySelector('#phone-nav-inbox'))
    }).pipe(Effect.scoped),
  )

  it.effect('folds after a real scroll up, and comes back on a scroll down, by its handle, a swipe to the right, the end and another view', () =>
    Effect.gen(function* () {
      yield* onPhone
      const page = yield* bootConfigured({ places: ['threads', 'new', 'projects', 'search'], hides: 'scroll' })
      const nav = yield* appeared(page.element, '#phone-nav')
      const thread = yield* appeared(page.element, '#thread-view')
      const list = document.createElement('div')
      list.setAttribute('data-part', 'thread-scroll')
      thread.append(list)
      // The thread counts its offset from its end: 0 at the newest message, negative above it.
      let top = 0
      Object.defineProperty(list, 'scrollTop', { get: () => top })
      const scrollBy = (by: number) => {
        top += by
        list.dispatchEvent(new Event('scroll'))
      }
      const drag = (by: number) => {
        list.dispatchEvent(new WheelEvent('wheel', { deltaY: by, bubbles: true }))
        scrollBy(by)
      }
      const folded = () => nav.hasAttribute('data-hidden')
      yield* untilDrawn(page.element, () => itemIds(page.element).length === 4)
      // The code that follows the scroll loads once the bar is drawn: it does once a scroll at the end opens a folded bar.
      nav.setAttribute('data-hidden', '')
      yield* untilDrawn(page.element, () => {
        scrollBy(0)
        return !folded()
      })
      drag(-100)
      assert.isFalse(folded(), 'a nudge keeps it')
      drag(5)
      drag(-100)
      assert.isTrue(folded(), 'a real scroll up folds it, a finger’s tremble included')
      scrollBy(-100)
      scrollBy(60)
      assert.isTrue(folded(), 'the thread moving its own offset is no scroll of the reader’s')
      drag(-600)
      drag(5)
      assert.isTrue(folded(), 'a tremble on the way up keeps it folded')
      drag(5)
      assert.isFalse(folded(), 'scrolling down brings it back at once, far from the end')
      drag(200)
      assert.isFalse(folded(), 'and it stays all the way down')
      drag(-100)
      assert.isFalse(folded(), 'a nudge up keeps it')
      drag(-100)
      assert.isTrue(folded(), 'the next real scroll up folds it again')

      const press = () => nav.querySelector<HTMLElement>('[data-phone-bar-show]')?.click()
      press()
      assert.isFalse(folded(), 'one press of the handle brings it back')
      drag(-200)
      assert.isTrue(folded(), 'after a press, a real scroll up folds it again')
      press()

      const touch = (type: string, clientX: number, clientY: number, from: Element = list) => {
        const event = new Event(type, { bubbles: true })
        Object.defineProperty(event, 'touches', { value: [{ clientX, clientY }] })
        from.dispatchEvent(event)
      }
      drag(-200)
      touch('touchstart', 100, 300)
      touch('touchmove', 130, 302)
      assert.isTrue(folded(), 'a short move to the right keeps it folded')
      touch('touchmove', 170, 360)
      assert.isTrue(folded(), 'a slanted move is a scroll')
      touch('touchmove', 200, 310)
      assert.isFalse(folded(), 'a swipe to the right brings it back')

      const code = document.createElement('pre')
      Object.defineProperty(code, 'scrollLeft', { value: 80 })
      list.append(code)
      drag(-200)
      touch('touchstart', 100, 300, code)
      touch('touchmove', 220, 300, code)
      assert.isTrue(folded(), 'a scrolled code block keeps the swipe for itself')
      scrollBy(-top)
      assert.isFalse(folded(), 'the end of the thread brings it back')

      drag(-200)
      assert.isTrue(folded())
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'projects', params: {} }) }))
      yield* untilDrawn(page.element, () => !folded())
    }).pipe(Effect.scoped),
  )
})

describe('the phone bar on an open thread', () => {
  const openThread = (page: { readonly element: Element; readonly root: { send: (message: ShellMessage) => void } }, threadId: string) =>
    Effect.gen(function* () {
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId } }) }))
      page.root.send(ShellMessage.SyncedThreadPanels())
      yield* appeared(page.element, `#thread-view [data-thread-panel="${threadId}"]`)
    })

  it.effect('draws over the page only when an open thread’s bar hides on scroll', () =>
    Effect.gen(function* () {
      yield* onPhone
      const hides = yield* bootConfigured({ places: ['threads', 'search'], hides: 'scroll' })
      yield* openThread(hides, 't1')
      yield* untilDrawn(hides.element, () => hides.element.querySelector('#phone-nav')?.hasAttribute('data-phone-bar-over') === true)
      assert.isTrue(
        hides.element.querySelector('#phone-nav')?.hasAttribute('data-phone-bar-over') ?? false,
        'an open thread with a folding bar keeps the bar over the page',
      )

      const fixed = yield* bootConfigured({ places: ['threads', 'search'] })
      yield* openThread(fixed, 't2')
      assert.isFalse(
        fixed.element.querySelector('#phone-nav')?.hasAttribute('data-phone-bar-over') ?? true,
        'a bar that does not hide on scroll stays in its row shape',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('keeps the new page and the other views as they were', () =>
    Effect.gen(function* () {
      yield* onPhone
      const page = yield* bootConfigured({ places: ['threads', 'new', 'search'], hides: 'scroll' })
      yield* openThread(page, '')
      assert.isNotNull(page.element.querySelector('#phone-nav[data-new-page]'), 'the new-thread page keeps its bar')
      assert.isFalse(page.element.querySelector('#phone-nav')?.hasAttribute('data-phone-bar-over') ?? true, 'the new page is not drawn over the page')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'threads', params: {} }) }))
      yield* appeared(page.element, '#phone-nav:not([data-new-page]) #phone-nav-threads[aria-current="page"]')
      assert.isFalse(page.element.querySelector('#phone-nav')?.hasAttribute('data-phone-bar-over') ?? true, 'the list view keeps its bar in the layout')
    }).pipe(Effect.scoped),
  )
})
