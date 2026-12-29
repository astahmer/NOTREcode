import { Effect, Queue, Stream, type Schema } from 'effect'
import { frameOf, type PageSample } from './page-stall.ts'

const identifier = (value: string) => (/^[a-zA-Z][\w.-]{0,79}$/u.test(value) ? value : '')
let worker: Worker | undefined
let command = ''
let actions = 0
let frame: PageSample['frame'] = null
let view = ''
let panels = 0
let build = ''

const send = () => {
  worker?.postMessage({ build, view, command, actions, panels, frame } satisfies PageSample)
  frame = null
}

export const pageCommand = (name: string) => {
  command = identifier(name)
  actions++
  send()
}

/** No message or command payloads. Sample only the shell and the browser's own frame attribution. */
const recordPage = (version: string, report: (input: Schema.Json) => void) => {
  if (typeof Worker === 'undefined') return () => undefined
  build = /^[\w.-]{1,80}$/u.test(version) ? version : ''
  let timer: number | undefined
  let observer: PerformanceObserver | undefined
  const stop = () => {
    worker?.terminate()
    worker = undefined
    window.clearInterval(timer)
    observer?.disconnect()
    frame = null
  }
  const sample = () => {
    const bodies = document.querySelectorAll('[data-wb-body]')
    panels = bodies.length
    view = identifier(
      document.activeElement?.closest('[data-wb-kind]')?.getAttribute('data-wb-kind') ??
        document.querySelector('[data-wb-kind][role="tabpanel"]')?.getAttribute('data-wb-kind') ??
        '',
    )
    send()
  }
  const start = () => {
    if (document.hidden || worker) return
    try {
      worker = new Worker(new URL('./page-stall-worker.ts', import.meta.url), { type: 'module', name: 'page-errors' })
      worker.onmessage = (event: MessageEvent<Schema.Json>) => report(event.data)
      worker.onerror = stop
      sample()
      timer = window.setInterval(sample, 1000)
      if (globalThis.PerformanceObserver?.supportedEntryTypes.includes('long-animation-frame')) {
        observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            if (!frame || entry.duration > frame.ms) frame = frameOf(entry, location.origin)
          }
          if (frame && frame.ms >= 5000) send()
        })
        observer.observe({ type: 'long-animation-frame' })
      }
    } catch {
      stop()
    }
  }
  const listeners = new AbortController()
  const options = { signal: listeners.signal, capture: true }
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()), options)
  window.addEventListener('pagehide', stop, options)
  window.addEventListener('pageshow', start, options)
  document.addEventListener('submit', () => pageCommand('submit'), options)
  document.addEventListener(
    'keydown',
    event => {
      if (event.key === 'Enter' && !event.repeat && !event.isComposing) pageCommand('enter')
    },
    options,
  )
  start()
  return () => {
    listeners.abort()
    stop()
  }
}

/** Switching the setting off closes the delivery stream, worker and timer together. */
export const recording = (
  on: boolean,
  start = (report: (input: Schema.Json) => void) => recordPage(document.querySelector('meta[name="notrecode-build"]')?.getAttribute('content') ?? '', report),
) =>
  on
    ? Stream.callback<Schema.Json>(queue =>
        Effect.acquireRelease(
          Effect.sync(() =>
            start(input => {
              Queue.offerUnsafe(queue, input)
            }),
          ),
          stop => Effect.sync(stop),
        ),
      )
    : Stream.empty
