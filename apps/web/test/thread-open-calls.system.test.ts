import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { bothViewports, callsOf, platform, seeAttached, seeVisible, servedSession, shootInto } from '@notrecode/web-testing'
import { Console, Effect, Option, Path, Schedule, Schema } from 'effect'

/**
 * What the page asks the server for when a person opens a thread at work (owner, 2026-12-24: over a minute with nothing
 * useful on a busy Mac). The server answers calls one after the other, so each one sent before the messages makes them
 * wait: opening one long thread sent 109 to 144 calls in its first second.
 *
 * The thread's messages are held back until the page asks for nothing more, as a busy server does. What it asked for by
 * then stands before the text the person came for; what it asks for afterwards is counted too. Both limits only go down.
 */
const limits = { beforeMessages: 54, whole: 117 }

const plainMessages = 120
const turns = 8
const helpers = ['Count apples', 'Count pears']

/** One call the page makes; the page sends several in one message, and each counts. */
const decodeCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.Literals(['Invoke', 'Stream']), id: Schema.String, operation: Schema.String, input: Schema.Unknown })),
)
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))
const decodeId = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))
const decodeHelpers = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ reported: Schema.Boolean }))))
const decodeRuns = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ state: Schema.String }))))
const runIsOver = (run: { readonly state: string }) => ['completed', 'failed', 'cancelled'].includes(run.state)

interface Sent {
  readonly id: string
  readonly operation: string
  /** Its input as text: the same call made twice has the same. */
  readonly input: string
  readonly at: number
}

/** The page's connection: what it asks for, with the answers of the calls `held` names kept back until `release`. */
const watchesCalls = (page: Page) =>
  Effect.promise(async () => {
    const sent: Array<Sent> = []
    const kept: Array<() => void> = []
    let held: (operation: string) => boolean = () => false
    await page.routeWebSocket(
      () => true,
      ws => {
        const server = ws.connectToServer()
        ws.onMessage(message => {
          const calls = callsOf(message).flatMap(text => Option.toArray(decodeCall(text)))
          for (const call of calls) sent.push({ id: call.id, operation: call.operation, input: JSON.stringify(call.input) ?? '', at: performance.now() })
          server.send(message)
        })
        server.onMessage(message => {
          const id = Option.getOrUndefined(decodeAnswer(message))?.id
          const operation = sent.findLast(call => call.id === id)?.operation
          if (operation !== undefined && held(operation)) kept.push(() => ws.send(message))
          else ws.send(message)
        })
      },
    )
    /** The page sent something, and nothing more for half a second. */
    const quiet = Effect.sync(() => performance.now() - (sent.at(-1)?.at ?? Number.POSITIVE_INFINITY) > 500).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: still => still }),
    )

    return {
      sent,
      quiet,
      hold: (operations: (operation: string) => boolean) => void (held = operations),
      release: () => {
        held = () => false
        for (const send of kept.splice(0)) send()
      },
    }
  })

/** `3× config.get (2 different)`, the most repeated first. */
const told = (calls: ReadonlyArray<Sent>) =>
  Object.entries(Object.groupBy(calls, call => call.operation))
    .map(([operation, made]) => ({ operation, times: made?.length ?? 0, different: new Set(made?.map(call => call.input)).size }))
    .toSorted((a, b) => b.times - a.times || a.operation.localeCompare(b.operation))
    .map(({ operation, times, different }) => (times === 1 ? operation : `${times}× ${operation} (${different} different)`))
    .join(', ')

/** What each chip, badge and strip around the messages says, by its name. */
const chips = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('[data-wb-slot-item]')
      .evaluateAll(items =>
        items.map(item => `${item.getAttribute('data-wb-slot-item') ?? ''}: ${(item.textContent ?? '').replaceAll(/\s+/gu, ' ').trim().slice(0, 60)}`),
      ),
  )

const firstMessage = '#messages [data-message-id] >> nth=0'
const holdsMessages = (operation: string) => operation.startsWith('messages.')

describe('web: the calls that opening a thread makes', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'few leave before its messages, the rest stays under its limit, and an older page never waits for a badge',
      () =>
        Effect.gen(function* () {
          const note = (count: number) => `Note ${count} about the harvest`
          const steps = Array.from({ length: turns }, (_, turn) => turn + 1)
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            script: JSON.stringify([
              // A `match` reads a conversation's first message, so the thread's turns are told apart by their order. A helper's
              // answer may wake the thread for a turn of its own: that one takes the next pair, and the last lines are spare.
              ...steps.flatMap(turn => [
                {
                  match: note(1),
                  toolCalls: [
                    { name: 'agent_delegate', params: { tasks: helpers.map(name => ({ task: `${name} for step ${turn}`, agent: 'worker', title: name })) } },
                  ],
                },
                { match: note(1), text: ['All counted.'] },
                ...helpers.map(name => ({ match: `${name} for step ${turn}`, text: ['Counted.'] })),
              ]),
              ...Array.from({ length: turns * helpers.length * 2 }, () => ({ match: note(1), text: ['Nothing more to count.'] })),
            ]),
            plugins: {
              'agent-loop': {
                config: {
                  agents: [
                    { id: 'default', tools: ['agent.delegate'], model: 'scripted/default' },
                    { id: 'worker', tools: [], model: 'scripted/default' },
                  ],
                },
              },
            },
          })
          yield* call('owner', 'config.set', { key: 'approvals.mode', value: 'full-access' })
          const say = (thread: string, text: string) => call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text }] })
          const others = yield* Effect.forEach(['Fruit prices', 'Orchard map', 'Harvest dates'], title =>
            Effect.flatMap(call('owner', 'threads.create', { title }), decodeId),
          )
          const { id: thread } = yield* Effect.flatMap(call('owner', 'threads.create', { title: 'The harvest' }), decodeId)
          for (let count = 1; count <= plainMessages; count += 1) yield* say(thread, `${note(count)}, long enough to take a line of its own.`)
          for (const turn of steps) {
            yield* say(thread, `Step ${turn}. See thread:${others[turn % others.length]?.id ?? ''}`)
            yield* call('owner', 'agent.run', { threadId: thread, wait: true })
          }
          // A helper's answer wakes the thread for one more turn, whose messages the page would follow with reads of their own:
          // the thread is at rest once every helper has reported, no run of it is left, and two looks find the same last message.
          const look = Effect.gen(function* () {
            const reported = yield* Effect.flatMap(call('owner', 'agent.children', { threadId: thread, limit: 100 }), decodeHelpers)
            const runs = yield* Effect.flatMap(call('owner', 'runs.list', { threadId: thread, limit: 200 }), decodeRuns)
            const last = yield* call('owner', 'messages.list', { thread, order: 'desc', limit: 1 })

            const open = { helpers: reported.filter(helper => !helper.reported).length, runs: runs.filter(run => !runIsOver(run)).map(run => run.state) }

            return {
              rests: reported.length > 0 && open.helpers === 0 && open.runs.length === 0,
              last,
              told: JSON.stringify({ helpers: reported.length, open }),
            }
          })
          const seen = { last: '', told: '' }
          const rested = yield* Effect.map(look, ({ rests, last, told }) => {
            const same = last === seen.last
            seen.last = last
            seen.told = told

            return rests && same
          }).pipe(Effect.repeat({ schedule: Schedule.spaced('500 millis'), until: rested => rested }), Effect.timeoutOption('1 minute'))
          yield* Console.log(`the thread before it is opened: ${seen.told}`)
          assert.isTrue(Option.isSome(rested), `the thread never came to rest: ${seen.told}`)

          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'threads', 'artifacts') })
          const over: Array<string> = []
          for (const viewport of bothViewports) {
            const page = yield* open(viewport, viewport.name)
            const link = yield* loginLink('owner')
            yield* Effect.promise(() => page.goto(link))
            yield* seeAttached(page, '#connection[data-status="connected"]')

            const calls = yield* watchesCalls(page)
            calls.hold(holdsMessages)
            yield* Effect.promise(() => page.goto(new URL(`/?view=thread&thread=${thread}`, link).href))
            yield* calls.quiet
            const before = [...calls.sent]
            calls.release()
            yield* seeVisible(page, firstMessage)
            yield* calls.quiet
            const after = calls.sent.slice(before.length)
            const first = calls.sent[0]?.at ?? 0
            yield* Console.log(
              [
                `${viewport.name}: ${before.length} calls before the messages, ${calls.sent.length} in all, ${calls.sent.filter(each => each.at < first + 1000).length} in the first second`,
                `  before: ${told(before)}`,
                `  after: ${told(after)}`,
                `  around the messages: ${(yield* chips(page)).toSorted().join(' | ')}`,
              ].join('\n'),
            )
            yield* shoot(page, `thread-opened-${viewport.name}.png`)
            // More than one mark means a message arrived meanwhile, and its reads are not those of an opening.
            if (calls.sent.filter(each => each.operation === 'threads.see').length > 1) over.push(`${viewport.name}: the thread was still being written`)
            if (before.length > limits.beforeMessages) over.push(`${viewport.name}: ${before.length} calls before the messages`)
            if (calls.sent.length > limits.whole) over.push(`${viewport.name}: ${calls.sent.length} calls in all`)

            // Opened again on a server that answers nothing but the messages: the person scrolls up meanwhile.
            calls.sent.length = 0
            calls.hold(operation => !holdsMessages(operation))
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, firstMessage)
            const atScroll = calls.sent.length
            // The pane runs from the bottom up: 0 is its newest end, so its oldest is as far below 0 as it is tall.
            yield* Effect.promise(() =>
              page
                .locator('[id^="thread-scroll"]')
                .first()
                .evaluate(pane => pane.scrollTo({ top: -pane.scrollHeight })),
            )
            yield* calls.quiet
            const page2 = calls.sent.findIndex((each, index) => index >= atScroll && each.operation === 'messages.list')
            yield* Console.log(`${viewport.name}: at the scroll ${atScroll} calls were out, the older page left as number ${page2 + 1} of ${calls.sent.length}`)
            if (page2 === -1) over.push(`${viewport.name}: the scroll asked for no older page`)
            // One group of waiting reads may be under way: `places` in waiting-line.ts.
            else if (page2 - atScroll > 12) over.push(`${viewport.name}: ${page2 - atScroll} calls left before the older page`)
            calls.release()
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(over, [], `opening a thread asks for more than it may: ${limits.beforeMessages} before its messages, ${limits.whole} in all`)
          assert.deepStrictEqual(pageErrors, [])
        }),
      // The bundle is built, eight turns with two helpers each run, and four pages open.
      240_000,
    )
  })
})
