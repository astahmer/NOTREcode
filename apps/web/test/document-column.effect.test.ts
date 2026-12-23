// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { documentColumnClass } from '@notrecode/web-plugin/document-column'
import { DocumentColumn, documentWidthOverride, documentWidthPatch } from '../src/web/views/column-handle-component.ts'
import { DocumentWidth } from '../src/web/document-width.ts'
import { appeared } from './fixtures/appeared.ts'

/**
 * Every panel page's width handle (`views/column-handle-component.ts`): the shared page marker gives a panel a column,
 * the handle drags, nudges and resets it, the setting (`web.documentWidth`) is what a new panel starts at, and each panel
 * instance keeps its own dragged width (plugin rule 7), so two pages of one kind resize apart.
 */

const handleSelector = '[data-part="column-handle"]'

/** The dock body a panel page is drawn in: the shell puts the handle beside the page there (`data-wb-body`). */
const panelBody = (options: { readonly panel: string; readonly base: number; readonly width?: number; readonly header?: number }): Element => {
  const host = document.createElement('div')
  host.setAttribute('data-wb-body', '')
  // A laid-out panel: `width` is the box the page centres in, which bounds how wide a drag goes (0: not laid out).
  if (options.width !== undefined) host.getBoundingClientRect = () => new DOMRect(0, 0, options.width ?? 0, 600)
  const column = document.createElement('div')
  column.className = documentColumnClass
  // A class default, as the page classes carry it: the handle measures it, then writes the width it shows.
  column.setAttribute('style', `max-width: ${options.base}px`)
  column.textContent = options.panel
  if (options.header !== undefined) {
    const header = document.createElement('header')
    header.setAttribute('data-panel-header', '')
    // Stuck to the pane's top, as the shared header is.
    header.getBoundingClientRect = () => new DOMRect(0, 0, options.width ?? 0, options.header)
    column.append(header)
  }
  host.append(column)
  document.body.append(host)
  return host
}

/** Mounts one panel's handle into a fresh body and hands back the host once its width is on the page and its drag is live. */
const mounted = (options: { readonly panel: string; readonly base: number; readonly width?: number; readonly header?: number; readonly initial?: number }) =>
  Effect.gen(function* () {
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => panelBody(options)),
      created => Effect.sync(() => created.remove()),
    )
    yield* BrowserHost.mountEffect(DocumentColumn, { panel: options.panel, kind: 'inbox' }, host, { head: false })
    // The mount that attaches the drag runs after the first paint: its readiness attribute is the signal, not a timer.
    yield* appeared(host, '[data-part="column-handle"][data-drag="ready"]')
    yield* widthApplied(host, options.initial ?? options.base)

    return host
  })

const handleOf = (host: Element) => {
  const handle = host.querySelector(handleSelector)
  assert.instanceOf(handle, HTMLElement)
  return handle
}

const columnOf = (host: Element) => {
  const column = host.querySelector(`.${documentColumnClass}`)
  assert.instanceOf(column, HTMLElement)
  return column
}

const widthOf = (host: Element) => Number(handleOf(host).getAttribute('aria-valuenow'))

/** The width the page carries now, as the handle wrote it on the page's own style. */
const applied = (host: Element): string => columnOf(host).style.maxWidth

/** Resolves once the handle wrote the width onto the page's style. */
const widthApplied = (host: Element, width: number) =>
  Effect.callback<void>(resume => {
    const read = () => columnOf(host).style.maxWidth
    if (read() === `${width}px`) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (read() !== `${width}px`) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(columnOf(host), { attributes: true })
    return Effect.sync(() => observer.disconnect())
  })

const drag = (host: Element, width: number) => {
  const handle = handleOf(host)
  handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 0, button: 0 }))
  // The pointer leaves the 24 px strip: the drag keeps resizing until it is released.
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: Math.round(width / 2) }))
  window.dispatchEvent(new PointerEvent('pointerup', { clientX: Math.round(width / 2) }))
}

/** The same drag, with the pointer at a given x: a laid-out panel's width is twice the pointer's distance from its centre. */
const dragTo = (host: Element, clientX: number) => {
  const handle = handleOf(host)
  handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 0, button: 0 }))
  window.dispatchEvent(new PointerEvent('pointermove', { clientX }))
  window.dispatchEvent(new PointerEvent('pointerup', { clientX }))
}

const press = (host: Element, key: string, shift = false) =>
  handleOf(host).dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: shift, bubbles: true, cancelable: true }))

/** Each test starts from the page's own address, no panel width in it. */
const freshAddress = () => window.history.replaceState(null, '', '/')

describe('web: a panel page’s width handle', () => {
  it.effect('a drag widens the page, the arrows nudge it, and a double-click goes back to the page’s default', () =>
    Effect.gen(function* () {
      freshAddress()
      const host = yield* mounted({ panel: 'p1', base: 900 })
      assert.strictEqual(widthOf(host), 900, 'the page’s own default is the width it starts at')
      yield* widthApplied(host, 900)

      drag(host, 1000)
      yield* appeared(host, '[aria-valuenow="1000"]')
      yield* widthApplied(host, 1000)

      press(host, 'ArrowLeft')
      yield* appeared(host, '[aria-valuenow="1032"]')
      press(host, 'ArrowRight', true)
      yield* appeared(host, '[aria-valuenow="968"]')

      handleOf(host).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      yield* appeared(host, '[aria-valuenow="900"]')
      yield* widthApplied(host, 900)

      // Home does what the double-click does.
      press(host, 'ArrowLeft')
      yield* appeared(host, '[aria-valuenow="932"]')
      press(host, 'Home')
      yield* appeared(host, '[aria-valuenow="900"]')
    }),
  )

  it.effect('the handle starts below the panel’s header, whose grip drags the panel, and stays there while the page scrolls', () =>
    Effect.gen(function* () {
      freshAddress()
      const host = yield* mounted({ panel: 'p1', base: 900, width: 900, header: 52 })
      const strip = host.querySelector('[data-part="document-column-handle-host"]')
      assert.instanceOf(strip, HTMLElement)
      assert.deepStrictEqual([strip.style.top, strip.style.bottom], ['52px', '12px'])

      host.scrollTop = 200
      host.dispatchEvent(new Event('scroll'))
      assert.deepStrictEqual([strip.style.top, strip.style.bottom], ['252px', '-188px'])
    }),
  )

  it.effect('two panels of one kind keep their own widths: resizing one leaves the other as it was', () =>
    Effect.gen(function* () {
      freshAddress()
      const left = yield* mounted({ panel: 'p1', base: 880 })
      const right = yield* mounted({ panel: 'p2', base: 880 })
      assert.strictEqual(widthOf(left), 880)
      assert.strictEqual(widthOf(right), 880)

      drag(left, 1040)
      yield* appeared(left, '[aria-valuenow="1040"]')
      yield* widthApplied(left, 1040)
      assert.strictEqual(widthOf(right), 880, 'the other panel stayed where it was')
      assert.strictEqual(applied(right), '880px')
    }),
  )

  it.effect('a dragged width rides the panel’s own address parameter, and a reset drops it', () =>
    Effect.gen(function* () {
      // A link carries two panels' widths: each page opens on its own.
      freshAddress()
      window.history.replaceState(null, '', '/?p.web.p1.width=1000&p.web.p2.width=920')
      assert.strictEqual(documentWidthOverride({ instance: 'p1', search: window.location.search }), 1000)
      assert.strictEqual(documentWidthOverride({ instance: 'p2', search: window.location.search }), 920)
      assert.deepStrictEqual(documentWidthPatch({ instance: 'p1', width: null }), { 'p.web.width': null, 'p.web.p1.width': null })
      assert.deepStrictEqual(documentWidthPatch({ instance: 'p1', width: 1040 }), { 'p.web.width': null, 'p.web.p1.width': '1040' })

      const left = yield* mounted({ panel: 'p1', base: 880, initial: 1000 })
      const right = yield* mounted({ panel: 'p2', base: 880, initial: 920 })
      assert.strictEqual(widthOf(left), 1000, 'the first panel opens on its own width')
      assert.strictEqual(widthOf(right), 920, 'and the second on its own')
    }),
  )

  it.effect('web.documentWidth is the width a new panel starts at, by kind, and a reset goes back to it', () =>
    Effect.gen(function* () {
      freshAddress()
      // The setting maps a panel kind to the width a new panel of it starts at, inside the drag's bounds.
      assert.strictEqual(DocumentWidth.settingOf({ inbox: 920, 'settings-section': 1000 }, 'inbox'), 920)
      assert.strictEqual(DocumentWidth.settingOf({ 'settings-section': 1000 }, 'inbox'), null, 'a kind the setting does not name keeps its class default')
      assert.strictEqual(DocumentWidth.settingOf({ inbox: 'wide' }, 'inbox'), null, 'a value that is not a number is no width')
      assert.strictEqual(DocumentWidth.settingOf({ inbox: 9000 }, 'inbox'), DocumentWidth.max, 'a value past the ceiling is the ceiling')
      assert.strictEqual(DocumentWidth.settingOf({ inbox: 10 }, 'inbox'), 480, 'and one below the narrowest is the narrowest')
      assert.strictEqual(DocumentWidth.effective({ setting: 920, override: null, fallback: 1200 }), 920, 'the setting wins over the page’s default')
      assert.strictEqual(DocumentWidth.effective({ setting: 920, override: 760, fallback: 1200 }), 760, 'a panel’s own drag wins over the setting')
      assert.strictEqual(DocumentWidth.effective({ setting: null, override: null, fallback: null }), null, 'nothing chosen leaves the class default')

      const host = yield* mounted({ panel: 'p1', base: 880 })
      assert.strictEqual(widthOf(host), 880, 'a page with no setting keeps its own default')
      yield* widthApplied(host, 880)
      handleOf(host).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      yield* appeared(host, '[aria-valuenow="880"]')
    }),
  )

  it.effect('a wide panel lets its page fill it: a drag and the arrows reach the panel’s own width, not a fixed ceiling', () =>
    Effect.gen(function* () {
      freshAddress()
      const host = yield* mounted({ panel: 'p1', base: 1200, width: 2200 })
      assert.strictEqual(widthOf(host), 1200, 'the page starts at its class default')
      yield* appeared(host, '[aria-valuemax="2200"]')
      assert.strictEqual(handleOf(host).getAttribute('aria-valuemax'), '2200', 'the handle’s widest is the panel’s own width')
      // The panel is 2200 wide with its left edge at 0: its centre is 1100, so a pointer at 50 asks for 2100.
      dragTo(host, 50)
      yield* appeared(host, '[aria-valuenow="2100"]')
      yield* widthApplied(host, 2100)
      // To the panel’s own edge: the page fills the panel, past the old 1600 px ceiling.
      dragTo(host, 0)
      yield* appeared(host, '[aria-valuenow="2200"]')
      yield* widthApplied(host, 2200)
      // An arrow never pushes past the panel’s own width.
      press(host, 'ArrowLeft')
      yield* appeared(host, '[aria-valuenow="2200"]')
      assert.strictEqual(applied(host), '2200px')
      // A double-click goes back to the page’s class default, as on any panel.
      handleOf(host).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      yield* appeared(host, '[aria-valuenow="1200"]')
      yield* widthApplied(host, 1200)
    }),
  )
})
