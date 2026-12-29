import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Path } from 'effect'
import { chromium } from '@playwright/test'
import { rolldown } from 'rolldown'

/**
 * What one typed letter costs the names in an unsent message (`plugins/draft-names/src/ui/draft-names.ts`), in a phone-sized
 * Chromium with its processor slowed four times. The matcher alone, on invented names: no server and no composer. One
 * JSON line per case; no timing assertion.
 */

const slowdown = 4
const sizes = [
  { parts: 50, threads: 200, files: 500 },
  { parts: 200, threads: 200, files: 20_000 },
  { parts: 200, threads: 2_000, files: 20_000 },
]
const sentence = 'continue what we decided in the rounding thread and make the side panel have 24px padding, then look at the export file again please. '
const drafts = [
  { draft: 'one sentence', before: 0 },
  { draft: 'after 3,000 characters', before: 3_000 },
]

/** The matcher as one classic script, so the page needs no server. */
const bundle = async (input: string) => {
  const build = await rolldown({ input })
  try {
    const { output } = await build.generate({ format: 'iife', name: 'Matcher', minify: true })
    return output[0].code
  } finally {
    await build.close()
  }
}

/** Runs in the page: builds the names, then types the sentence letter by letter and times each reading. */
const typeInPage = `(({ parts, threads, files, before, sentence }) => {
  const words = 'invoice total retry webhook client billing export table search panel layout session token budget report market ledger refund coupon address country'.split(' ')
  const word = at => words[(at * 7919) % words.length]
  const list = (count, make) => Array.from({ length: count }, (_, at) => make(at))
  const catalogue = {
    parts: list(parts, at => ({ id: 'P' + at, label: word(at) + ' ' + word(at + 3) + ' panel' })),
    threads: list(threads, at => ({ id: 't' + at, label: word(at) + ' ' + word(at + 5) + ' ' + word(at + 9) + ' ' + at })),
    files: list(files, at => 'src/' + word(at) + '/' + word(at + 2) + '-' + at + '.ts'),
  }
  const { files: paths, ...rest } = catalogue
  let start = performance.now()
  const names = new Matcher.DraftNames({ ...rest, files: [] })
  const slices = [performance.now() - start]
  for (let from = 0; from < paths.length; from += 1000) {
    start = performance.now()
    names.addFiles(paths.slice(from, from + 1000))
    slices.push(performance.now() - start)
  }
  const written = sentence.repeat(Math.ceil(before / sentence.length))
  const letters = Array.from(sentence, (_, at) => {
    const text = written + sentence.slice(0, at + 1)
    const from = performance.now()
    names.read(text)
    return performance.now() - from
  })
  const sorted = letters.toSorted((a, b) => a - b)
  const at = share => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))].toFixed(2))
  return { loadMs: Math.round(slices.reduce((sum, ms) => sum + ms, 0)), longestLoadMs: Number(Math.max(...slices).toFixed(1)), firstMs: Number(letters[0].toFixed(2)), medianMs: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
})`

const measure = async (script: string) => {
  const browser = await chromium.launch()
  try {
    const lines: Array<string> = []
    for (const size of sizes) {
      for (const { draft, before } of drafts) {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
        try {
          const page = await context.newPage()
          await page.addScriptTag({ content: script })
          const session = await context.newCDPSession(page)
          await session.send('Emulation.setCPUThrottlingRate', { rate: slowdown })
          const result = await page.evaluate(`${typeInPage}(${JSON.stringify({ ...size, before, sentence })})`)
          lines.push(JSON.stringify({ ...size, draft, slowdown, result }))
        } finally {
          await context.close()
        }
      }
    }
    return lines
  } finally {
    await browser.close()
  }
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const input = path.resolve('plugins/draft-names/src/ui/draft-names.ts')
  const script = yield* Effect.tryPromise(() => bundle(input))
  yield* Effect.sync(() => console.log(JSON.stringify({ matcherCharacters: script.length })))
  for (const line of yield* Effect.tryPromise(() => measure(script))) yield* Effect.sync(() => console.log(line))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
