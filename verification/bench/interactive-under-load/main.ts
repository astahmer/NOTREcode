import { connect } from '@notrecode/sdk'
import { Option, Schema } from 'effect'

/**
 * Interactive call latency on a serve while background reads and notification writes run beside it. Probes fire on a
 * fixed clock, never waiting on the previous answer, so a stall shows as latency instead of hiding as fewer samples.
 * One JSON line per operation: count, failures, p50, p95, p99 and max in ms. See README.md for the load around it.
 */

const [url = '', secondsText = '60', backgroundText = '0', thread = ''] = process.argv.slice(2)
const token = process.env['NOTRECODE_TOKEN'] ?? ''
const seconds = Number(secondsText)
const backgroundWorkers = Number(backgroundText)
const probeEveryMs = 250

const client = await connect(url, { token })

const samples = new Map<string, Array<number>>()
const failures = new Map<string, number>()
const record = (operation: string, ms: number) => samples.set(operation, [...(samples.get(operation) ?? []), ms])
const fail = (operation: string) => failures.set(operation, (failures.get(operation) ?? 0) + 1)

/** What a probe sends: the few input shapes the probed operations take. */
type ProbeInput = Readonly<Record<string, string | number | ReadonlyArray<string>>>

const timed = async (operation: string, input: ProbeInput, label = operation) => {
  const start = performance.now()
  try {
    const answer = await client.call(operation, input)
    record(label, performance.now() - start)
    return answer
  } catch {
    fail(label)
    return undefined
  }
}

const deadline = performance.now() + seconds * 1000
const running = () => performance.now() < deadline

const decodeInboxPage = Schema.decodeUnknownOption(Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }))

const firstUnreadId = async () => {
  const page = decodeInboxPage(await client.call('inbox.list', { status: 'unread', limit: 1 }))
  return Option.isSome(page) ? page.value.items[0]?.id : undefined
}

const readId = await firstUnreadId()

const interactive: ReadonlyArray<readonly [string, ProbeInput]> = [
  ['ui.contributions', {}],
  ['inbox.counts', {}],
  ['inbox.list', { status: 'all', view: 'for-you', limit: 30 }],
  ['threads.get', { thread }],
  ...(readId === undefined ? [] : [['inbox.markRead', { ids: [readId] }] as const]),
]

const background: ReadonlyArray<readonly [string, ProbeInput]> = [
  ['usage.thread', { threadId: thread }],
  ['ui.contextCards', { threadId: thread }],
  ['threads.list', {}],
  ['runs.list', {}],
  ['workstream.board', { threadId: thread }],
]

const sleep = (ms: number) => new Promise(resolve => globalThis.setTimeout(resolve, ms))

const probes = async () => {
  const inFlight: Array<Promise<unknown>> = []
  while (running()) {
    for (const [operation, input] of interactive) inFlight.push(timed(operation, input))
    await sleep(probeEveryMs)
  }
  await Promise.all(inFlight)
}

const backgroundWorker = async (offset: number) => {
  for (let index = offset; running(); index += 1) {
    const [operation, input] = background[index % background.length] ?? ['threads.list', {}]
    await timed(operation, input, `bg:${operation}`)
  }
}

const writer = async () => {
  for (let index = 0; running(); index += 1) {
    await timed(
      'notifications.send',
      { participant: { id: 'local', kind: 'human', installation: null }, title: `load ${index}`, body: 'synthetic', thread },
      'bg:notifications.send',
    )
    await sleep(500)
  }
}

await Promise.all([
  probes(),
  ...Array.from({ length: backgroundWorkers }, (_, offset) => backgroundWorker(offset)),
  ...(backgroundWorkers > 0 ? [writer()] : []),
])

const percentile = (sorted: ReadonlyArray<number>, p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? Number.NaN)

for (const operation of [...failures.keys()].filter(key => !samples.has(key)))
  console.log(JSON.stringify({ operation, count: 0, failed: failures.get(operation) }))
for (const [operation, values] of [...samples].toSorted(([a], [b]) => a.localeCompare(b))) {
  const sorted = values.toSorted((a, b) => a - b)
  console.log(
    JSON.stringify({
      operation,
      count: sorted.length,
      failed: failures.get(operation) ?? 0,
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      p99: percentile(sorted, 0.99),
      max: Math.round(sorted.at(-1) ?? Number.NaN),
    }),
  )
}
await client[Symbol.asyncDispose]()
