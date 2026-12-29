// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Option, Schema, Stream } from 'effect'
import { threadsList } from '../src/contracts.ts'
import { threadsCountsWatch, threadsFacts, type ThreadFacts } from '../src/facts-contracts.ts'
import { ThreadList } from '../src/ui/thread-list.ts'

/**
 * Owner 2026-12-28: pressing "Show subagents" on a row with hundreds of children showed nothing for a few seconds. The press now
 * reacts in the same frame: the arrow turns and placeholder lines appear while the first page is still read, and the rows
 * replace them once the read answers. The read is held back by a Deferred here, so no sleep says when it lands.
 */

const thread = (id: string, updatedAt: number) => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const fact = (id: string, over: Partial<ThreadFacts> = {}): ThreadFacts => ({
  thread: id,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  backgroundJobs: 0,
  waitReason: '',
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  inLine: false,
  wake: null,
  resumesAt: null,
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
  ...over,
})

const counts = {
  all: 1,
  archived: 0,
  pinned: 0,
  done: 0,
  unread: 0,
  answered: 0,
  needsYou: 0,
  working: 0,
  inLine: 0,
  waiting: 0,
  elsewhere: [],
  attention: 0,
  settleAfter: 86_400_000,
  waitingAfter: 120_000,
  sections: { 'needs-you': 0, pinned: 0, active: 0, waiting: 0, failed: 0, idle: 1, done: 0 },
  activeSubagents: [],
  runningThreads: [],
  subagents: [],
}

const button = (element: Element): HTMLButtonElement => {
  if (!(element instanceof HTMLButtonElement)) throw new Error(`the row's chevron is a button, not ${element.tagName}`)

  return element
}

const appeared = (element: Element, selector: string) =>
  Effect.callback<Element>(resume => {
    const found = element.querySelector(selector)
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = element.querySelector(selector)
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const gone = (element: Element, selector: string) =>
  Effect.callback<void>(resume => {
    if (element.querySelector(selector) === null) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (element.querySelector(selector) !== null) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const lead = thread('lead', 10)
const sub = thread('sub', 9)

/**
 * The page's connection. The list's own reads are answered here: the subagent page of `lead` is held at `release`, and
 * the failed-subagents read of `lead` (`failed: true`, asked on its own while the row opens) answers at once with
 * `failed`, which is empty unless a test names an old failed subagent.
 */
const heldClient = (input: {
  readonly started: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
  readonly failed?: ReadonlyArray<ReturnType<typeof thread>>
}) => {
  const answered = <A>(operation: { readonly output: Schema.Codec<A, unknown> }, value: Schema.Json): Effect.Effect<A> => {
    const decoded = Schema.decodeUnknownOption(operation.output)(value)
    return Option.isSome(decoded) ? Effect.succeed(decoded.value) : Effect.die(`a fixture does not match ${String(operation.output)}`)
  }

  return KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, asked) => {
      if (operation.id === threadsList.id) {
        const request = Schema.decodeUnknownOption(Schema.Struct({ parent: Schema.optionalKey(Schema.String), failed: Schema.optionalKey(Schema.Boolean) }))(
          asked,
        )
        if (Option.isSome(request) && request.value.parent === 'lead' && request.value.failed === true)
          return answered(operation, { threads: input.failed ?? [], next: null, empty: [] })
        if (Option.isSome(request) && request.value.parent === 'lead')
          return Effect.gen(function* () {
            yield* Deferred.succeed(input.started, undefined)
            yield* Deferred.await(input.release)
            return yield* answered(operation, { threads: [sub], next: null, empty: [] })
          })
        return answered(operation, { threads: [lead], next: null, empty: [] })
      }
      if (operation.id === threadsFacts.id) {
        const request = Schema.decodeUnknownOption(Schema.Struct({ threads: Schema.Array(Schema.String) }))(asked)
        if (Option.isNone(request)) return Effect.die('threads.facts was asked without the threads it reads')
        return answered(operation, {
          facts: request.value.threads.map(id => (id === 'lead' ? fact('lead', { subagents: 600 }) : fact(id, { parent: 'lead', state: 'failed' }))),
        })
      }
      if (operation.id === 'projects.list') return answered(operation, { projects: [] })
      return Effect.die(`the thread list should not call ${operation.id} here`)
    },
    invokeById: operation => (operation === 'config.get' ? Effect.succeed({ settings: [] }) : Effect.die(`the thread list should not call ${operation} here`)),
    stream: operation => {
      if (operation.id === threadsCountsWatch.id) return Stream.concat(Stream.fromEffect(answered(operation, counts)), Stream.never)
      return Stream.never
    },
    generations: Stream.never,
    status: Stream.never,
    nextAttempt: Stream.never,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
}

describe('a row’s subagents while their first page is read', () => {
  it.effect('pressing its chevron turns the arrow and draws placeholder lines at once, and the rows replace them when the read answers', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const client = heldClient({ started, release })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement('div')
          document.body.append(created)
          return created
        }),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(ThreadList, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      const toggle = button(yield* appeared(element, '[data-row-children="lead"]'))

      toggle.click()
      const loading = yield* appeared(element, '[data-row-children-loading="lead"]')
      const turned = element.querySelector('[data-row-children="lead"]')
      assert.strictEqual(turned?.getAttribute('aria-expanded'), 'true', 'the arrow turns in the same frame')
      assert.include(loading.textContent ?? '', 'Loading subagents…')
      assert.lengthOf(element.querySelectorAll('[data-row-children-loading="lead"]'), 3)
      // The first line says it loads; the other two hold a skeleton bar in place of their words.
      assert.lengthOf(element.querySelectorAll('[data-row-children-loading="lead"] [aria-hidden="true"] span'), 2)
      assert.isNull(element.querySelector('[data-thread="sub"]'))
      yield* Deferred.await(started)
      assert.isNotNull(yield* Effect.sync(() => element.querySelector('[data-row-children-loading="lead"]')), 'the read is held and the placeholders stay')
      yield* Deferred.succeed(release, undefined)
      const child = yield* appeared(element, '[data-thread="sub"]')
      assert.strictEqual(child.getAttribute('data-child-of'), 'lead')
      yield* gone(element, '[data-row-children-loading="lead"]')
      assert.strictEqual(element.querySelectorAll('[data-row-children-loading="lead"]').length, 0)
    }).pipe(Effect.scoped),
  )

  it.effect('an old failed subagent that is not on the newest page is drawn once the row opens', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const old = thread('old-failed', 1)
      const client = heldClient({ started, release, failed: [old] })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement('div')
          document.body.append(created)
          return created
        }),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(ThreadList, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      const toggle = button(yield* appeared(element, '[data-row-children="lead"]'))

      toggle.click()
      yield* Deferred.await(started)
      yield* Deferred.succeed(release, undefined)
      const drawn = yield* appeared(element, '[data-thread="old-failed"]')
      assert.strictEqual(drawn.getAttribute('data-child-of'), 'lead', 'the failed subagent is a child of the row that opened')
      const page = yield* appeared(element, '[data-thread="sub"]')
      assert.strictEqual(page.getAttribute('data-child-of'), 'lead')
      yield* gone(element, '[data-row-children-loading="lead"]')
    }).pipe(Effect.scoped),
  )
})
