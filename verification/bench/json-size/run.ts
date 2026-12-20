import { Console, Effect } from 'effect'
import { jsonByteSize } from '../../../plugins/observability/src/json-size.ts'

/**
 * What sizing one traced answer costs: `output.bytes` is measured on every operation answer, and a thread page of
 * messages is the large one. Prints the time per call and the heap one call grows by (a GC before each measured call, none
 * during it, so its garbage counts), next to `JSON.stringify` + UTF-8 encoding for scale. A bench, not a test: it never asserts.
 *
 *   node --expose-gc verification/bench/json-size/run.ts [--messages 500] [--rounds 200]
 */

const flag = (name: string, fallback: number) => {
  const index = process.argv.indexOf(name)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}

const messages = flag('--messages', 500)
const rounds = flag('--rounds', 200)

const answer = {
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `msg-${index.toString().padStart(8, '0')}`,
    threadId: '0f26f62f-899d-4b5e-96c0-9df4dea65e0a',
    seq: index,
    at: 1734567890123 + index * 1000,
    author: { kind: index % 2 === 0 ? 'user' : 'agent', id: index % 2 === 0 ? 'owner' : 'claude' },
    parts: [
      { kind: 'text', text: `Message ${index}: ${'lorem ipsum dolor sit amet '.repeat(12)}` },
      { kind: 'tool', name: 'fs.read', input: { path: `src/file-${index}.ts`, limit: 200 }, output: { bytes: 4096 + index, lines: [1, 2, 3, 4, 5] } },
    ],
    usage: { input: 1200 + index, output: 340, cached: 0.25 },
  })),
  cursor: { before: 'msg-00000000', more: true },
}

const gc = 'gc' in globalThis && typeof globalThis.gc === 'function' ? globalThis.gc : undefined

const measure = (label: string, run: () => number) =>
  Effect.gen(function* () {
    for (let warm = 0; warm < 20; warm += 1) run()
    let bytes = 0
    let heapGrown = 0
    const started = performance.now()
    for (let round = 0; round < rounds; round += 1) bytes = run()
    const millis = (performance.now() - started) / rounds
    for (let round = 0; round < rounds; round += 1) {
      gc?.()
      const heapBefore = process.memoryUsage().heapUsed
      run()
      heapGrown += process.memoryUsage().heapUsed - heapBefore
    }
    const heapPerCall = heapGrown / rounds
    yield* Console.log(`${label.padEnd(24)} ${millis.toFixed(3)} ms/call  ${(heapPerCall / 1024).toFixed(1)} KiB heap/call  (${bytes} bytes)`)
  })

const encoder = new TextEncoder()

Effect.runSync(
  Effect.gen(function* () {
    yield* Console.log(`${messages} messages, ${rounds} rounds, gc ${gc === undefined ? 'unavailable (pass --expose-gc)' : 'forced before each row'}`)
    yield* measure('jsonByteSize', () => jsonByteSize(answer))
    yield* measure('JSON.stringify + encode', () => encoder.encode(JSON.stringify(answer)).length)
  }),
)
