import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { highlightLimits, Highlight } from '../src/highlight.ts'
import { HighlightOffThread } from '../src/highlight-off-thread.ts'

/**
 * The code view's colours (code viewer slice 4): shiki off the page's thread, the lines on screen first, and nothing
 * over the size cap (the code viewer's `highlightMaxBytes` setting). Vitest has no Worker, so the batches run on the
 * page's thread here: the same calls the worker makes.
 */
describe('HighlightOffThread', () => {
  const file = (count: number) => Array.from({ length: count }, (_, index) => `const v${String(index + 1)} = ${String(index + 1)}`).join('\n')

  /** Runs the batches with the real highlighter, recording each request's first line and length in the order they run. */
  const collect = (input: Parameters<typeof HighlightOffThread.batches>[0]) =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const batches = yield* Stream.runCollect(
        HighlightOffThread.batches(input, ask =>
          Effect.suspend(() => {
            // Recorded when the request runs, as the worker receives it, not when the stream is built.
            asked.push(`${ask.code.split('\n')[0] ?? ''} ×${String(ask.code.split('\n').length)}`)
            return HighlightOffThread.onPage(ask)
          }),
        ),
      )

      return { asked, batches: [...batches] }
    })

  it.effect('a long file colours the visible lines first, then the whole file from line 1', () =>
    Effect.gen(function* () {
      const { asked, batches } = yield* collect({ code: file(100), language: 'ts', maxBytes: 200_000, visible: { from: 41, to: 50 } })
      assert.deepStrictEqual(asked, ['const v41 = 41 ×10', 'const v1 = 1 ×100'])
      assert.deepStrictEqual(
        batches.map(batch => [batch.from, batch.lines.length]),
        [
          [41, 10],
          [1, 100],
        ],
      )
      assert.strictEqual(batches[0]?.lines[0]?.map(token => token.text).join(''), 'const v41 = 41')
    }),
  )

  it.effect('a short file is coloured whole in one batch', () =>
    Effect.gen(function* () {
      const { asked, batches } = yield* collect({ code: file(12), language: 'ts', maxBytes: 200_000, visible: { from: 1, to: 10 } })
      assert.deepStrictEqual(asked, ['const v1 = 1 ×12'])
      assert.deepStrictEqual(
        batches.map(batch => batch.from),
        [1],
      )
    }),
  )

  it.effect('over the cap, or in a language with no grammar, the file stays plain and nothing is asked', () =>
    Effect.gen(function* () {
      const code = file(100)
      const over = yield* collect({ code, language: 'ts', maxBytes: code.length - 1, visible: { from: 1, to: 10 } })
      assert.deepStrictEqual(over, { asked: [], batches: [] })
      const plain = yield* collect({ code, language: 'notes.txt', maxBytes: 200_000, visible: { from: 1, to: 10 } })
      assert.deepStrictEqual(plain, { asked: [], batches: [] })
    }),
  )

  it.effect('the setting replaces both built-in caps: a file past the line cap is coloured under a larger byte cap', () =>
    Effect.gen(function* () {
      const code = Array.from({ length: highlightLimits.lines + 10 }, () => 'x').join('\n')
      assert.isNull(yield* Highlight.lines({ code, language: 'ts' }))
      const lines = yield* Highlight.lines({ code, language: 'ts', maxBytes: code.length })
      assert.strictEqual(lines?.length, highlightLimits.lines + 10)
      assert.isNull(yield* Highlight.lines({ code: 'const a = 1', language: 'ts', maxBytes: 4 }))
    }),
  )
})
