import type { Locator, Page } from '@playwright/test'
import { accessibleName, labelsOf } from './aria.ts'
import { drawnText, isDrawn } from './drawn.ts'
import * as input from './input.ts'
import { NeedsBrowser, withoutMeasures } from './needs-browser.ts'
import { byRole, byText, inOrder, type RoleOptions, select, textMatches } from './select.ts'
import { dial, type Heard, type PageSocket, type SocketRoute } from './sockets.ts'
import { topLayer } from './top-layer.ts'

/**
 * The page a test draws in its own process, answering the part of Playwright's `Page` the browser tests use, so a case
 * moves out of a browser by changing how its session opens. Anything it does not answer throws `NeedsBrowser`.
 *
 * One limit does not throw: the stylesheet is not read. A control that a style rule hides (a phone-only button on a
 * desktop page) counts as visible and takes a click here, so a green click is no proof that a person can see the control.
 * A claim that something shows at one width only belongs in a browser.
 */

/** How the page's document is drawn and taken down again; the harness that owns the server gives it. */
export interface LiveDocument {
  readonly resize: (size: { readonly width: number; readonly height: number }) => void
  /** Draws the page at the address the location holds. */
  readonly mount: () => Promise<void>
  readonly unmount: () => Promise<void>
}

interface Timeout {
  readonly timeout?: number
}
type State = 'attached' | 'detached' | 'visible' | 'hidden'

/** A wait on this page never needs a cold dev server's minutes; a machine busy with other gates still gets this long. */
const longestWait = 30_000
/** Playwright's `0` means no limit of its own. */
const patience = (timeout: number | undefined) => Math.min(timeout === undefined || timeout === 0 ? longestWait : timeout, longestWait)

/** Reads until `read` answers something, a turn of the event loop at a time: no DOM signal covers a property a view set. */
const until = async <A>(options: { readonly read: () => A | undefined; readonly timeout: number | undefined; readonly late: () => string }): Promise<A> => {
  const limit = patience(options.timeout)
  const end = performance.now() + limit
  for (;;) {
    const found = options.read()
    if (found !== undefined) return found
    if (performance.now() > end) throw new Error(`Timeout ${limit}ms exceeded: ${options.late()}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const shown = (element: Element) => (element.outerHTML.length > 160 ? `${element.outerHTML.slice(0, 160)}…` : element.outerHTML)

/** Playwright's surface over `target`: a member it lacks is a claim only a browser can answer. */
const only = <A extends object>(target: A, name: string): A =>
  new Proxy(target, {
    get: (from, key) => {
      if (Reflect.has(from, key)) {
        // SAFETY: `Reflect.has` just found the key on it.
        const value: unknown = from[key as keyof A]
        return typeof value === 'function' ? value.bind(from) : value
      }
      // A promise resolving to the page asks it for `then`; a symbol is the runtime's own question.
      if (typeof key === 'symbol' || key === 'then' || key === 'toJSON' || key === 'asymmetricMatch' || key === '$$typeof' || key === 'nodeType')
        return undefined
      return () => {
        throw new NeedsBrowser(`${name}.${key}()`)
      }
    },
  })

interface Filter {
  readonly hasText?: string | RegExp
  readonly hasNotText?: string | RegExp
  readonly has?: Locator
  readonly hasNot?: Locator
  readonly visible?: boolean
}

/** The live locator behind each one handed out, for `has`, `and` and `or`. */
const behind = new WeakMap<object, LiveLocator>()
const liveOf = (locator: Locator): LiveLocator => {
  const live = behind.get(locator)
  if (live === undefined) throw new Error('a locator of another page cannot be combined with one of this page')
  return live
}

type Find = () => ReadonlyArray<Element>
type Scope = () => ReadonlyArray<ParentNode>

/** What a test may give an event it dispatches. */
interface GivenInit extends PointerEventInit, KeyboardEventInit {}

const eventOf = (name: string, init: GivenInit): Event => {
  if (/^(?:pointer|click|contextmenu)/u.test(name)) return new PointerEvent(name, init)
  if (/^(?:mouse|dblclick)/u.test(name)) return new MouseEvent(name, init)
  if (name.startsWith('key')) return new KeyboardEvent(name, init)
  return new Event(name, init)
}

abstract class Finder {
  protected abstract readonly scope: Scope
  protected abstract readonly label: string
  protected abstract readonly alive: () => void

  protected from(find: (root: ParentNode) => ReadonlyArray<Element>, label: string, filter: Filter = {}): Locator {
    const { scope, alive } = this
    const base = new LiveLocator({
      find: () => {
        alive()
        const roots = scope()
        const [root] = roots
        return roots.length === 1 && root !== undefined ? find(root) : inOrder(roots.flatMap(at => [...find(at)]))
      },
      label: this.label === '' ? label : `${this.label} >> ${label}`,
      alive,
    })
    return Object.keys(filter).length === 0 ? base.handed() : base.filter(filter)
  }

  locator(selector: string | Locator, filter: Filter = {}): Locator {
    if (typeof selector === 'string') return this.from(root => select(root, selector), selector, filter)
    const inner = liveOf(selector)
    return this.from(root => inner.elements().filter(element => root.contains(element) && root !== element), inner.name, filter)
  }
  getByRole(role: string, options: RoleOptions = {}): Locator {
    return this.from(root => byRole(root, role, options), `role=${role}${options.name === undefined ? '' : `[name=${String(options.name)}]`}`)
  }
  getByText(text: string | RegExp, options: { readonly exact?: boolean } = {}): Locator {
    return this.from(root => byText(root, text, options.exact), `text=${String(text)}`)
  }
  getByLabel(text: string | RegExp, options: { readonly exact?: boolean } = {}): Locator {
    return this.from(
      root =>
        [...root.querySelectorAll('*')].filter(element =>
          element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby')
            ? textMatches(accessibleName(element), text, options.exact)
            : element.matches('input, select, textarea, button, output') &&
              labelsOf(element).some(label => textMatches(label.textContent ?? '', text, options.exact)),
        ),
      `label=${String(text)}`,
    )
  }
  getByPlaceholder(text: string | RegExp, options: { readonly exact?: boolean } = {}): Locator {
    return this.#byAttribute('placeholder', text, options.exact)
  }
  getByTitle(text: string | RegExp, options: { readonly exact?: boolean } = {}): Locator {
    return this.#byAttribute('title', text, options.exact)
  }
  getByTestId(id: string): Locator {
    return this.#byAttribute('data-testid', id, true)
  }
  #byAttribute(name: string, text: string | RegExp, exact = false): Locator {
    return this.from(
      root => [...root.querySelectorAll(`[${name}]`)].filter(element => textMatches(element.getAttribute(name) ?? '', text, exact)),
      `${name}=${String(text)}`,
    )
  }
}

class LiveLocator extends Finder {
  readonly #find: Find
  protected readonly label: string
  protected readonly alive: () => void
  protected readonly scope: Scope

  constructor(options: { readonly find: Find; readonly label: string; readonly alive: () => void }) {
    super()
    this.#find = options.find
    this.label = options.label
    this.alive = options.alive
    this.scope = options.find
  }

  get name(): string {
    return this.label
  }
  elements(): ReadonlyArray<Element> {
    return this.#find()
  }
  handed(): Locator {
    // SAFETY: the members here have Playwright's signatures, and `only` refuses every other one.
    const locator = only<object>(this, 'locator') as Locator
    behind.set(locator, this)
    return locator
  }
  #narrow(keep: (found: ReadonlyArray<Element>) => ReadonlyArray<Element>, label: string): Locator {
    return new LiveLocator({ find: () => keep(this.#find()), label: `${this.label}${label}`, alive: this.alive }).handed()
  }
  override toString(): string {
    return `locator(${this.label})`
  }

  filter(filter: Filter): Locator {
    return this.#narrow(
      found =>
        found.filter(element => {
          if (filter.hasText !== undefined && !textMatches(element.textContent ?? '', filter.hasText)) return false
          if (filter.hasNotText !== undefined && textMatches(element.textContent ?? '', filter.hasNotText)) return false
          if (filter.visible !== undefined && isDrawn(element) !== filter.visible) return false
          if (
            filter.has !== undefined &&
            !liveOf(filter.has)
              .elements()
              .some(inner => inner !== element && element.contains(inner))
          )
            return false
          return (
            filter.hasNot === undefined ||
            !liveOf(filter.hasNot)
              .elements()
              .some(inner => inner !== element && element.contains(inner))
          )
        }),
      `[${Object.entries(filter)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ')}]`,
    )
  }
  first(): Locator {
    return this.nth(0)
  }
  last(): Locator {
    return this.nth(-1)
  }
  nth(index: number): Locator {
    return this.#narrow(found => {
      const element = found.at(index)
      return element === undefined ? [] : [element]
    }, ` >> nth=${index}`)
  }
  and(other: Locator): Locator {
    return this.#narrow(found => found.filter(element => liveOf(other).elements().includes(element)), ` and ${liveOf(other).name}`)
  }
  or(other: Locator): Locator {
    return this.#narrow(found => inOrder([...found, ...liveOf(other).elements()]), ` or ${liveOf(other).name}`)
  }
  async all(): Promise<ReadonlyArray<Locator>> {
    return this.#find().map((_, index) => this.nth(index))
  }
  async count(): Promise<number> {
    return this.#find().length
  }

  /** The one element, or none yet. More than one is a claim about nobody in particular: it fails at once. */
  #one(): Element | undefined {
    const found = this.#find()
    if (found.length > 1)
      throw new Error(`strict mode violation: ${this.toString()} resolved to ${found.length} elements:\n${found.slice(0, 5).map(shown).join('\n')}`)
    return found[0]
  }
  #attached(options: Timeout = {}): Promise<Element> {
    return until({ read: () => this.#one(), timeout: options.timeout, late: () => `waiting for ${this.toString()}` })
  }
  /** The element once a person could act on it: drawn, enabled and not behind a modal dialog. */
  #ready(options: Timeout & { readonly force?: boolean } = {}): Promise<Element> {
    let why = 'no element matches'
    return until({
      read: () => {
        const element = this.#one()
        if (element === undefined) {
          why = 'no element matches'
          return undefined
        }
        if (options.force === true) return element
        why = ''
        if (!isDrawn(element)) why = 'the element is not visible'
        else if (
          element.closest('button, input, select, textarea, fieldset')?.hasAttribute('disabled') === true ||
          element.closest('[aria-disabled="true"]') !== null
        )
          why = 'the element is not enabled'
        else if (!topLayer.reaches(element)) why = 'the element is inert, or behind an open dialog'
        return why === '' ? element : undefined
      },
      timeout: options.timeout,
      late: () => `${why}: ${this.toString()}${this.#find()[0] === undefined ? '' : ` ${shown(this.#find()[0] ?? document.body)}`}`,
    })
  }

  async waitFor(options: Timeout & { readonly state?: State } = {}): Promise<void> {
    const state = options.state ?? 'visible'
    await until({
      read: () => {
        const element = this.#one()
        const drawn = element !== undefined && isDrawn(element)
        const there = { attached: element !== undefined, detached: element === undefined, visible: drawn, hidden: !drawn }[state]
        return there ? true : undefined
      },
      timeout: options.timeout,
      late: () =>
        `waiting for ${this.toString()} to be ${state}${this.#find()[0] === undefined ? `; no element matches on a page reading: ${drawnText(document.body).replace(/\n/gu, ' | ').slice(0, 600)}` : `; it is ${shown(this.#find()[0] ?? document.body)}`}`,
    })
  }
  async click(options: Timeout & input.ClickOptions & { readonly force?: boolean; readonly position?: unknown; readonly trial?: boolean } = {}): Promise<void> {
    if (options.position !== undefined) throw new NeedsBrowser('locator.click({ position })')
    const element = await this.#ready(options)
    if (options.trial === true) return
    input.click(element, options)
    await input.settled()
  }
  async dblclick(options: Timeout = {}): Promise<void> {
    const element = await this.#ready(options)
    input.click(element)
    input.click(element, { clickCount: 2 })
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, composed: true, detail: 2 }))
    await input.settled()
  }
  async tap(options: Timeout = {}): Promise<void> {
    input.click(await this.#ready(options), { touch: true })
    await input.settled()
  }
  async hover(options: Timeout = {}): Promise<void> {
    input.hover(await this.#ready(options))
    await input.settled()
  }
  async focus(options: Timeout = {}): Promise<void> {
    const element = await this.#attached(options)
    if (element instanceof HTMLElement) element.focus()
    await input.settled()
  }
  async blur(options: Timeout = {}): Promise<void> {
    const element = await this.#attached(options)
    if (element instanceof HTMLElement) element.blur()
    await input.settled()
  }
  async fill(value: string, options: Timeout = {}): Promise<void> {
    input.fill(await this.#ready(options), value)
    await input.settled()
  }
  async clear(options: Timeout = {}): Promise<void> {
    await this.fill('', options)
  }
  async press(chord: string, options: Timeout = {}): Promise<void> {
    await this.focus(options)
    input.press(chord)
    await input.settled()
  }
  async pressSequentially(text: string, options: Timeout = {}): Promise<void> {
    await this.focus(options)
    await input.type(text)
    await input.settled()
  }
  async type(text: string, options: Timeout = {}): Promise<void> {
    await this.pressSequentially(text, options)
  }
  async setChecked(checked: boolean, options: Timeout = {}): Promise<void> {
    if ((await this.isChecked(options)) !== checked) await this.click(options)
  }
  async check(options: Timeout = {}): Promise<void> {
    await this.setChecked(true, options)
  }
  async uncheck(options: Timeout = {}): Promise<void> {
    await this.setChecked(false, options)
  }
  async selectOption(value: string, options: Timeout = {}): Promise<void> {
    const element = await this.#ready(options)
    if (!(element instanceof HTMLSelectElement)) throw new Error(`${this.toString()} is not a <select>`)
    const option = [...element.options].find(at => at.value === value || at.label === value)
    if (option === undefined) throw new Error(`${this.toString()} has no option ${value}`)
    element.value = option.value
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }
  async dispatchEvent(name: string, init: GivenInit = {}, options: Timeout = {}): Promise<void> {
    if (/^(?:drag|drop|touch|wheel)/u.test(name)) throw new NeedsBrowser(`locator.dispatchEvent('${name}')`)
    const element = await this.#attached(options)
    const given = { bubbles: true, cancelable: true, composed: true, ...init }
    element.dispatchEvent(eventOf(name, given))
    await input.settled()
  }
  async scrollIntoViewIfNeeded(options: Timeout = {}): Promise<void> {
    await this.#attached(options)
  }

  async getAttribute(name: string, options: Timeout = {}): Promise<string | null> {
    return (await this.#attached(options)).getAttribute(name)
  }
  async innerText(options: Timeout = {}): Promise<string> {
    return drawnText(await this.#attached(options))
  }
  async textContent(options: Timeout = {}): Promise<string | null> {
    return (await this.#attached(options)).textContent
  }
  async innerHTML(options: Timeout = {}): Promise<string> {
    return (await this.#attached(options)).innerHTML
  }
  async allInnerTexts(): Promise<ReadonlyArray<string>> {
    return this.#find().map(drawnText)
  }
  async allTextContents(): Promise<ReadonlyArray<string>> {
    return this.#find().map(element => element.textContent ?? '')
  }
  async inputValue(options: Timeout = {}): Promise<string> {
    const element = await this.#attached(options)
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return element.value
    throw new Error(`${this.toString()} is not a field`)
  }
  async isVisible(): Promise<boolean> {
    const element = this.#one()
    return element !== undefined && isDrawn(element)
  }
  async isHidden(): Promise<boolean> {
    return !(await this.isVisible())
  }
  async isDisabled(options: Timeout = {}): Promise<boolean> {
    const element = await this.#attached(options)
    return element.hasAttribute('disabled') || element.closest('fieldset[disabled]') !== null || element.getAttribute('aria-disabled') === 'true'
  }
  async isEnabled(options: Timeout = {}): Promise<boolean> {
    return !(await this.isDisabled(options))
  }
  async isChecked(options: Timeout = {}): Promise<boolean> {
    const element = await this.#attached(options)
    return element instanceof HTMLInputElement ? element.checked : element.getAttribute('aria-checked') === 'true'
  }
  async evaluate<R, A>(run: (element: Element, arg: A) => R, arg: A, options: Timeout = {}): Promise<Awaited<R>> {
    const element = await this.#attached(options)
    return await withoutMeasures(() => run(element, arg))
  }
  async evaluateAll<R, A>(run: (elements: ReadonlyArray<Element>, arg: A) => R, arg: A): Promise<Awaited<R>> {
    return await withoutMeasures(() => run([...this.#find()], arg))
  }
}

/** One line the page logged, as Playwright tells it. */
interface ConsoleLine {
  readonly type: () => string
  readonly text: () => string
}
/** What a page tells the tests that listen: an error, a line, the page that closed, a connection it opened. */
type Happening = Error | ConsoleLine | Page | Heard
type Listener = (payload: Happening) => void

/** One open page. Only one is drawn at a time: they would share the document, so opening another closes this one. */
export class LivePage extends Finder {
  protected readonly label = ''
  protected readonly alive: () => void
  protected readonly scope: Scope = () => [document]
  readonly #document: LiveDocument
  readonly #listeners = new Map<string, Array<Listener>>()
  readonly #handed: Page
  #size: { readonly width: number; readonly height: number }
  #open = true
  readonly #before: Array<() => void | Promise<void>> = []
  #loading: Promise<void> = Promise.resolve()
  readonly #socketRoutes: Array<SocketRoute> = []
  readonly keyboard: object
  readonly mouse: object

  constructor(options: { readonly document: LiveDocument; readonly size: { readonly width: number; readonly height: number } }) {
    super()
    this.#document = options.document
    this.#size = options.size
    this.alive = () => {
      if (!this.#open) throw new NeedsBrowser('a page used after it was closed, or beside a page opened later (several pages at once),')
    }
    this.keyboard = only(
      {
        press: async (chord: string) => this.#act(() => input.press(chord)),
        type: async (text: string) => this.#act(() => input.type(text)),
        insertText: async (text: string) => this.#act(() => input.insertText(text)),
      },
      'keyboard',
    )
    this.mouse = only(
      {
        // Leaving for the corner is how a test takes the pointer off a row; any other point needs a layout to be over something.
        move: async (x: number, y: number) => {
          if (x > 1 || y > 1) throw new NeedsBrowser(`mouse.move(${x}, ${y})`)
          await this.#act(() => input.hover(null))
        },
      },
      'mouse',
    )
    // SAFETY: the members here have Playwright's signatures, and `only` refuses every other one.
    this.#handed = only<object>(this, 'page') as Page
  }

  /** This page under Playwright's type, for the helpers and tests written against it. */
  get page(): Page {
    return this.#handed
  }
  async #act(run: () => void | Promise<void>): Promise<void> {
    this.alive()
    await run()
    await input.settled()
    await this.#loading
  }
  emit(event: string, payload: Happening): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(payload)
  }
  on(event: string, listener: Listener): Page {
    if (event !== 'pageerror' && event !== 'console' && event !== 'close' && event !== 'load' && event !== 'websocket')
      throw new NeedsBrowser(`page.on('${event}')`)
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener])
    return this.#handed
  }
  off(event: string, listener: Listener): Page {
    this.#listeners.set(
      event,
      (this.#listeners.get(event) ?? []).filter(own => own !== listener),
    )
    return this.#handed
  }

  /** The connection the page asks for, which the test hears or answers. */
  connect(url: string, protocols: ReadonlyArray<string>): PageSocket {
    return dial({ url, protocols, routes: this.#socketRoutes, heard: socket => this.emit('websocket', socket) })
  }
  /** From the page's next load on, as in a browser: a connection already open stays as it is. */
  async routeWebSocket(matches: SocketRoute['matches'], handle: SocketRoute['handle']): Promise<void> {
    this.#socketRoutes.push({ matches, handle })
  }

  url(): string {
    this.alive()
    return globalThis.location.href
  }
  async title(): Promise<string> {
    return document.title
  }
  isClosed(): boolean {
    return !this.#open
  }
  async close(): Promise<void> {
    if (!this.#open) return
    this.#open = false
    await this.#loading
    await this.#document.unmount()
    this.emit('close', this.#handed)
  }
  /** The browser around the page: its one answer here is the clipboard, which the test's own document always allows. */
  context(): object {
    return only({ grantPermissions: async (_names: ReadonlyArray<string>) => {} }, 'page.context()')
  }
  async bringToFront(): Promise<void> {
    this.alive()
  }
  /** A load the page or the test asks for: the page in place is taken down, and drawn again at the new address. */
  load(address: string, entry: 'push' | 'replace'): Promise<void> {
    const url = new URL(address, globalThis.location.href)
    if (url.origin !== globalThis.location.origin) throw new NeedsBrowser(`a load of '${address}'`)
    this.#loading = this.#loading.then(async () => {
      if (!this.#open) return
      await this.#document.unmount()
      const place = `${url.pathname}${url.search}${url.hash}`
      if (entry === 'push') globalThis.history.pushState(null, '', place)
      else globalThis.history.replaceState(null, '', place)
      for (const run of this.#before) await run()
      await this.#document.mount()
      this.emit('load', this.#handed)
    })
    return this.#loading
  }
  async reload(): Promise<null> {
    this.alive()
    await this.load(globalThis.location.href, 'replace')
    return null
  }
  async goto(address: string): Promise<null> {
    this.alive()
    await this.load(address, 'push')
    return null
  }
  async goBack(): Promise<null> {
    await this.#act(() => globalThis.history.back())
    return null
  }
  async goForward(): Promise<null> {
    await this.#act(() => globalThis.history.forward())
    return null
  }
  viewportSize() {
    return this.#size
  }
  /** The window's size, which the page's own `matchMedia` and `innerWidth` read; no style rule follows it. */
  async setViewportSize(size: { readonly width: number; readonly height: number }): Promise<void> {
    this.#size = size
    await this.#act(() => this.#document.resize(size))
  }
  /** `run` before the page is drawn, at every load from now on. */
  async addInitScript<A>(run: ((arg: A) => void | Promise<void>) | string, arg: A): Promise<void> {
    if (typeof run !== 'function') throw new NeedsBrowser('page.addInitScript of a string or a file')
    this.#before.push(() => run(arg))
  }

  async evaluate<R, A>(run: ((arg: A) => R) | string, arg: A): Promise<Awaited<R>> {
    this.alive()
    if (typeof run === 'string') throw new NeedsBrowser('page.evaluate of a string')
    return await withoutMeasures(() => run(arg))
  }
  async waitForFunction<R, A>(run: ((arg: A) => R) | string, arg: A, options: Timeout = {}): Promise<void> {
    if (typeof run === 'string') throw new NeedsBrowser('page.waitForFunction of a string')
    const end = performance.now() + patience(options.timeout)
    for (;;) {
      if (await this.evaluate(run, arg)) return
      if (performance.now() > end) throw new Error(`Timeout ${patience(options.timeout)}ms exceeded: waiting for ${run.toString()}`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  async waitForURL(wanted: string | RegExp | ((url: URL) => boolean), options: Timeout = {}): Promise<void> {
    const matches = (): boolean => {
      const { href } = globalThis.location
      if (typeof wanted === 'function') return wanted(new URL(href))
      if (wanted instanceof RegExp) return wanted.test(href)
      const glob = wanted
        .replace(/[.+^${}()|[\]\\?]/gu, '\\$&')
        .replace(/\*\*/gu, '\0')
        .replace(/\*/gu, '[^/]*')
        .replace(/\0/gu, '.*')
      return new RegExp(`^${glob}$`, 'u').test(href)
    }
    await until({
      read: () => (matches() ? true : undefined),
      timeout: options.timeout,
      late: () => `waiting for the address ${String(wanted)}; it is ${globalThis.location.href}`,
    })
  }
  async waitForLoadState(): Promise<void> {
    this.alive()
    await this.#loading
  }
  async waitForSelector(selector: string, options: Timeout & { readonly state?: State } = {}): Promise<void> {
    await this.locator(selector).waitFor(options)
  }
  async waitForTimeout(millis: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, millis))
  }

  async click(selector: string, options: Parameters<Locator['click']>[0] = {}): Promise<void> {
    await this.locator(selector).click(options)
  }
  async fill(selector: string, value: string, options: Timeout = {}): Promise<void> {
    await this.locator(selector).fill(value, options)
  }
  async press(selector: string, chord: string, options: Timeout = {}): Promise<void> {
    await this.locator(selector).press(chord, options)
  }
  async focus(selector: string, options: Timeout = {}): Promise<void> {
    await this.locator(selector).focus(options)
  }
  async hover(selector: string, options: Timeout = {}): Promise<void> {
    await this.locator(selector).hover(options)
  }
  async getAttribute(selector: string, name: string, options: Timeout = {}): Promise<string | null> {
    return this.locator(selector).getAttribute(name, options)
  }
  async innerText(selector: string, options: Timeout = {}): Promise<string> {
    return this.locator(selector).innerText(options)
  }
  async textContent(selector: string, options: Timeout = {}): Promise<string | null> {
    return this.locator(selector).textContent(options)
  }
  async inputValue(selector: string, options: Timeout = {}): Promise<string> {
    return this.locator(selector).inputValue(options)
  }
  async isVisible(selector: string): Promise<boolean> {
    return this.locator(selector).isVisible()
  }
  async dispatchEvent(selector: string, name: string, init?: GivenInit): Promise<void> {
    await this.locator(selector).dispatchEvent(name, init)
  }
}
