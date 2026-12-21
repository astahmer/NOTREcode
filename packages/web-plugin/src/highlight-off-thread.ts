import { Effect, Stream } from 'effect'
import { Highlight, type Token } from './highlight.ts'

/**
 * The code view's colours, off the page's thread and visible lines first (research/code-viewer-2026-12-20.md, slice 4).
 * A file is tokenized in a worker (`highlight-worker.ts`); when it is longer than twice what the reader sees, the lines
 * on screen are tokenized alone first, then the whole file replaces them, so the reader sees colour at once and the
 * rest (whose grammar state the slice cannot know, as a comment opened above it) settles in a moment later. Over
 * `maxBytes`, the code viewer's `highlightMaxBytes` setting, the file stays plain text. Where no worker can start (a
 * test, a worker that failed to load) the same calls run on the page's thread.
 */

type Lines = ReadonlyArray<ReadonlyArray<Token>>

/** One request to the worker. */
export interface HighlightAsk {
  readonly id: number
  readonly code: string
  readonly language: string
  readonly maxBytes: number
}

/** The worker's answer to request `id`: lines of tokens, or null when the code stays plain. */
export interface HighlightAnswer {
  readonly id: number
  readonly lines: Lines | null
}

/** Coloured lines from line `from` (1-based) on: a visible slice first, then the whole file from line 1. */
export interface ToneBatch {
  readonly from: number
  readonly lines: Lines
}

/** How a request is run: in the worker, or on the page's thread where none can start. */
type Run = (input: { readonly code: string; readonly language: string; readonly maxBytes: number }) => Effect.Effect<Lines | null>

const onPage: Run = input => Highlight.lines(input).pipe(Effect.orElseSucceed(() => null))

let worker: Worker | null | undefined
let nextId = 0
/** Each pending request's resume: the worker's lines, or `failed` when the worker died and the page must answer. */
const waiting = new Map<number, (lines: Lines | null | 'failed') => void>()

/** The page's one highlight worker, started on first use; null where workers cannot start or the worker failed. */
const workerOf = (): Worker | null => {
  if (worker !== undefined) return worker
  if (typeof Worker === 'undefined') return (worker = null)
  try {
    const started = new Worker(new URL('./highlight-worker.ts', import.meta.url), { type: 'module', name: 'highlight' })
    started.addEventListener('message', (event: MessageEvent<HighlightAnswer>) => {
      waiting.get(event.data.id)?.(event.data.lines)
      waiting.delete(event.data.id)
    })
    started.addEventListener('error', () => {
      // A worker that cannot load (in development, a module it imports touches the page) answers nothing: what waits on
      // it, and every later request, runs on the page's thread instead of staying plain.
      worker = null
      for (const resolve of waiting.values()) resolve('failed')
      waiting.clear()
    })
    return (worker = started)
  } catch {
    return (worker = null)
  }
}

const offThread: Run = input => {
  const target = workerOf()
  if (target === null) return onPage(input)
  return Effect.callback<Lines | null>(resume => {
    const id = nextId++
    waiting.set(id, lines => resume(lines === 'failed' ? onPage(input) : Effect.succeed(lines)))
    const ask: HighlightAsk = { id, ...input }
    target.postMessage(ask)
    return Effect.sync(() => waiting.delete(id))
  })
}

/**
 * The batches that colour `code`: nothing over `maxBytes`; the lines `visible` covers (1-based, inclusive) first when
 * the file is more than twice as long, then the whole file. `run` is the worker, or the page's thread in a test.
 */
const batches = (
  input: {
    readonly code: string
    readonly language: string
    readonly maxBytes: number
    readonly visible: { readonly from: number; readonly to: number }
  },
  run: Run = offThread,
): Stream.Stream<ToneBatch> => {
  if (input.code.length > input.maxBytes || Highlight.languageOf(input.language) === undefined) return Stream.empty
  const all = input.code.split('\n')
  const from = Math.max(1, input.visible.from)
  const to = Math.min(all.length, Math.max(from, input.visible.to))
  const whole = Stream.fromEffect(run({ code: input.code, language: input.language, maxBytes: input.maxBytes })).pipe(
    Stream.filter((lines): lines is Lines => lines !== null),
    Stream.map((lines): ToneBatch => ({ from: 1, lines })),
  )
  if (all.length <= (to - from + 1) * 2) return whole
  const slice = Stream.fromEffect(run({ code: all.slice(from - 1, to).join('\n'), language: input.language, maxBytes: input.maxBytes })).pipe(
    Stream.filter((lines): lines is Lines => lines !== null),
    Stream.map((lines): ToneBatch => ({ from, lines })),
  )
  return Stream.concat(slice, whole)
}

export class HighlightOffThread {
  static readonly batches = batches
  static readonly onPage = onPage
}
