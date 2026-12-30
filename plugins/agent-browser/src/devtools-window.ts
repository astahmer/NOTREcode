import { Schema } from 'effect'

/**
 * What DevTools needs to run in a frame of the Browser panel. The frame has an origin of its own, so nothing Chromium's
 * code or an inspected page does in it reaches NOTREcode; that also takes away the storage, the cache, the workers and
 * the socket DevTools counts on. This script, the first of the page, puts stand-ins there: what DevTools remembers lasts
 * as long as the frame, and its socket is the panel around it (`postMessage` both ways, one protocol message each).
 */
export const devToolsBridgeScript = `(() => {
  const failed = why => parent.postMessage({ failed: String(why?.message ?? why).slice(0, 200) }, '*')
  addEventListener('error', ({ error, message }) => { if (error ?? message) failed(error ?? message) })
  addEventListener('unhandledrejection', ({ reason }) => failed(reason))
  const theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'default'
  const storage = kept => new Proxy({
    getItem: key => kept.get(String(key)) ?? null,
    setItem: (key, value) => void kept.set(String(key), String(value)),
    removeItem: key => void kept.delete(String(key)),
    clear: () => kept.clear(),
    key: index => [...kept.keys()][index] ?? null,
    get length() { return kept.size },
  }, {
    get: (own, key) => key in own ? own[key] : kept.get(key),
    set: (own, key, value) => { kept.set(key, String(value)); return true },
    has: (own, key) => key in own || kept.has(key),
    deleteProperty: (own, key) => { kept.delete(key); return true },
    ownKeys: () => [...kept.keys()],
    getOwnPropertyDescriptor: (own, key) => kept.has(key) ? { value: kept.get(key), enumerable: true, configurable: true, writable: true } : undefined,
  })
  const put = (name, value) => Object.defineProperty(window, name, { value })
  put('localStorage', storage(new Map([['ui-theme', JSON.stringify(theme)]])))
  put('sessionStorage', storage(new Map()))
  const nothing = { match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => false }
  put('caches', { open: async () => nothing, has: async () => false, delete: async () => false, keys: async () => [], match: async () => undefined })
  put('WebSocket', class extends EventTarget {
    readyState = 0
    constructor() {
      super()
      addEventListener('message', ({ source, data }) => { if (source === parent && this.readyState === 1) this.onmessage?.({ data }) })
      setTimeout(() => { this.readyState = 1; this.onopen?.({}) })
    }
    send(text) { parent.postMessage(text, '*') }
    close() { this.readyState = 3; this.onclose?.({}) }
  })
  const Own = Worker
  put('Worker', class extends Own {
    constructor(url, options) {
      super(URL.createObjectURL(new Blob(['import ' + JSON.stringify(String(url))], { type: 'text/javascript' })), options)
    }
  })
})()
`

export const devToolsBridgeFile = 'notrecode-bridge.js'
export const devToolsPage = 'devtools_app.html'

/**
 * DevTools' page, with the script above before all of its own. Its own policy is dropped: the route sends a stricter one.
 * The style picks Chrome's own grey palette: with no Chrome window to ask, DevTools would paint its bars blue.
 */
export const devToolsPageWithBridge = (html: string) =>
  html
    .replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/u, '')
    .replace(
      '<meta charset="utf-8">',
      `<meta charset="utf-8"><style>body{--user-color-source:baseline-grayscale}</style><script src="./${devToolsBridgeFile}"></script>`,
    )

/** What the script says of an error nothing in DevTools caught: why it did not start, when it never speaks. */
export const devToolsFailure = Schema.Struct({ failed: Schema.String })
