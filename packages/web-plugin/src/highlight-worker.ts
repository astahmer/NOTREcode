/// <reference lib="webworker" />
import { Effect } from 'effect'
import { Highlight } from './highlight.ts'
import type { HighlightAnswer, HighlightAsk } from './highlight-off-thread.ts'

/**
 * The highlighter's worker (`highlight-off-thread.ts` starts it): shiki tokenizes a whole file in tens of milliseconds
 * to seconds, which on the page's thread froze scrolling while a large file coloured. Each request is one
 * `Highlight.lines` call; the answer carries the request's id, so the page drops one it no longer needs.
 */
declare const self: DedicatedWorkerGlobalScope

self.addEventListener('message', (event: MessageEvent<HighlightAsk>) => {
  const ask = event.data
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the worker's message handler is its entry boundary: no runtime exists in a worker
  Effect.runFork(
    Highlight.lines({ code: ask.code, language: ask.language, maxBytes: ask.maxBytes }).pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((lines): HighlightAnswer => ({ id: ask.id, lines })),
      Effect.flatMap(answer => Effect.sync(() => self.postMessage(answer))),
    ),
  )
})
