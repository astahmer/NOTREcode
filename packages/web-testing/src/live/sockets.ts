import { framesOf } from '@notrecode/transport/frames'
import type { WebSocketRoute } from '@playwright/test'

/**
 * The page's connections, as Playwright hands them to a test: `page.on('websocket')` hears the frames of the real
 * connection, and `page.routeWebSocket` stands between the page and the server, to hold, drop, change or cut them.
 * Unlike Playwright, a server message that joins several frames is told one frame at a time, so a test that holds one
 * answer holds nothing else.
 */

type Payload = string | Uint8Array<ArrayBuffer>
/** A frame as Playwright tells it; the connection itself when it closes. */
type Told = { readonly payload: Parameters<WebSocket['send']>[0] } | Heard
type Listener = (value: Told) => void

/** What the page's client holds: the part of a `WebSocket` its transport uses. */
export interface PageSocket extends Pick<EventTarget, 'addEventListener' | 'removeEventListener'> {
  readonly readyState: number
  readonly send: (data: Payload) => void
  readonly close: (code?: number, reason?: string) => void
}

export interface SocketRoute {
  readonly matches: string | RegExp | ((url: URL) => boolean)
  readonly handle: (route: WebSocketRoute) => void
}

const matches = (route: SocketRoute, url: string) =>
  typeof route.matches === 'function' ? route.matches(new URL(url)) : route.matches instanceof RegExp ? route.matches.test(url) : route.matches === url

const framesIn = <Data>(data: Data): ReadonlyArray<Data | string> => (typeof data === 'string' ? framesOf(data) : [data])

const message = (data: Payload) => Object.assign(new Event('message'), { data })
const closed = (code: number, reason: string) => Object.assign(new Event('close'), { code, reason, wasClean: code === 1000 })

/** The frames of one connection, told to a test that listens (`page.on('websocket')`). */
export class Heard {
  readonly #listeners = new Map<string, Array<Listener>>()
  readonly url: () => string
  constructor(url: string) {
    this.url = () => url
  }
  on(event: 'framesent' | 'framereceived' | 'close', listener: Listener): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener])
    return this
  }
  tell(event: 'framesent' | 'framereceived' | 'close', value: Told): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(value)
  }
}

const dialed = (url: string, protocols: ReadonlyArray<string>, heard: (socket: Heard) => void): WebSocket => {
  const socket = new WebSocket(url, [...protocols])
  const frames = new Heard(url)
  heard(frames)
  socket.addEventListener('message', event => {
    for (const payload of framesIn(event.data)) frames.tell('framereceived', { payload })
  })
  socket.addEventListener('close', () => frames.tell('close', frames))
  const send = socket.send.bind(socket)
  socket.send = data => {
    frames.tell('framesent', { payload: data })
    send(data)
  }

  return socket
}

/** A connection a test answers for: open at once unless the test joins it to the server, whose own opening it then has. */
class RoutedSocket implements PageSocket {
  // The document's own kind of target, which takes its events: this module can load before the process has a document.
  readonly #heard = new EventTarget()
  readonly addEventListener: PageSocket['addEventListener'] = (...listener) => this.#heard.addEventListener(...listener)
  readonly removeEventListener: PageSocket['removeEventListener'] = (...listener) => this.#heard.removeEventListener(...listener)
  #state = 0
  #server: WebSocket | undefined
  #fromPage: ((data: Payload) => void) | undefined
  #fromServer: ((data: Payload) => void) | undefined

  get readyState(): number {
    return this.#state
  }

  constructor(options: {
    readonly url: string
    readonly protocols: ReadonlyArray<string>
    readonly handle: SocketRoute['handle']
    readonly dial: () => WebSocket
  }) {
    const { url, protocols, handle, dial } = options
    const toServer = (data: Payload) => {
      const server = this.#server
      if (server === undefined) return
      if (server.readyState === 1) server.send(data)
      else server.addEventListener('open', () => server.send(data), { once: true })
    }
    const toPage = (data: Payload) => {
      if (this.#state === 1) this.#heard.dispatchEvent(message(data))
    }
    const route = {
      url: () => url,
      protocols: () => [...protocols],
      onMessage: (handler: (data: Payload) => void) => void (this.#fromPage = handler),
      send: toPage,
      close: async (end: { readonly code?: number; readonly reason?: string } = {}) => {
        this.#server?.close()
        this.#end(end.code ?? 1000, end.reason ?? '')
      },
      connectToServer: () => {
        const server = dial()
        this.#server = server
        this.#fromPage ??= toServer
        this.#fromServer ??= toPage
        server.addEventListener('open', () => this.#opened())
        server.addEventListener('message', event => {
          for (const frame of framesIn(event.data)) this.#fromServer?.(frame)
        })
        server.addEventListener('close', event => this.#end(event.code, event.reason))
        return {
          url: () => url,
          send: toServer,
          onMessage: (handler: (data: Payload) => void) => void (this.#fromServer = handler),
          close: async (end: { readonly code?: number; readonly reason?: string } = {}) => server.close(end.code, end.reason),
        }
      },
    }
    // The page listens to its socket once it holds it: the test's answer comes a turn later, as a network's does.
    setTimeout(() => {
      // SAFETY: `route` has the members the browser tests use, each with Playwright's own signature; a test asking for another one fails on it.
      handle(route as unknown as WebSocketRoute)
      if (this.#server === undefined) this.#opened()
    }, 0)
  }

  #opened(): void {
    if (this.#state !== 0) return
    this.#state = 1
    this.#heard.dispatchEvent(new Event('open'))
  }
  #end(code: number, reason: string): void {
    if (this.#state === 3) return
    this.#state = 3
    this.#heard.dispatchEvent(closed(code, reason))
  }
  send(data: Payload): void {
    this.#fromPage?.(data)
  }
  close(code?: number, reason?: string): void {
    if (this.#state === 3) return
    this.#server?.close(code, reason)
    this.#end(code ?? 1005, reason ?? '')
  }
}

/** Opens the page's connection to `url`, through the test's route when it has one for it. The last route given wins. */
export const dial = (options: {
  readonly url: string
  readonly protocols: ReadonlyArray<string>
  readonly routes: ReadonlyArray<SocketRoute>
  readonly heard: (socket: Heard) => void
}): PageSocket => {
  const { url, protocols, routes, heard } = options
  const real = () => dialed(url, protocols, heard)
  const route = routes.findLast(at => matches(at, url))

  return route === undefined ? real() : new RoutedSocket({ url, protocols, handle: route.handle, dial: real })
}
