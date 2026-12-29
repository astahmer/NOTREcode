/// <reference lib="webworker" />
import { pageWatch, type PageSample } from './page-stall.ts'
declare const self: DedicatedWorkerGlobalScope

// The main thread may never answer. Only open storage on an incident, replacing the previous report.
const save = (at: number, samples: ReadonlyArray<PageSample>) => {
  try {
    const open = indexedDB.open('notrecode.page-errors', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('stalls')
    open.onsuccess = () => {
      const db = open.result
      try {
        db.transaction('stalls', 'readwrite').objectStore('stalls').put({ at, samples }, 'latest')
      } finally {
        db.close()
      }
    }
  } catch {
    // Storage can be disabled. The console still gets the report.
  }
}

const watch = pageWatch()
const samples: PageSample[] = []
// Send the last pre-stall sample on recovery. A frame delivered later by PerformanceObserver
// enriches that same incident. Never submit the browser's older, local-only reports.
let incident: { id: string; at: number; sample: PageSample; durationMs: number } | undefined
let answered = 0
self.onmessage = (event: MessageEvent<PageSample>) => {
  const now = performance.now()
  watch.answer(now)
  answered = now
  samples.push(event.data)
  if (samples.length > 6) samples.shift()
  if (!incident) return
  const { frame } = event.data
  const recovered = incident.durationMs === 0
  if (recovered) incident.durationMs = Math.round(performance.timeOrigin + now - incident.at)
  if (!recovered && performance.timeOrigin + now - incident.at - incident.durationMs > 2000) {
    incident = undefined
    return
  }
  const attributed = frame !== null && frame.ms >= 5000
  if (recovered || attributed) {
    const { id, at, durationMs, sample } = incident
    self.postMessage({ ...sample, id, at, durationMs, frame: attributed ? frame : null })
    if (attributed) {
      save(at, samples)
      incident = undefined
    }
  }
}
setInterval(() => {
  const sample = samples.at(-1)
  if (sample && watch.tick(performance.now())) {
    const at = Math.round(performance.timeOrigin + answered)
    save(at, samples)
    const id = Array.from(crypto.getRandomValues(new Uint8Array(18)), byte => byte.toString(16).padStart(2, '0')).join('')
    incident = { id, at, sample, durationMs: 0 }
    console.error('Page unresponsive for five seconds. Reload to reconnect.', JSON.stringify(samples))
  }
}, 1000)
