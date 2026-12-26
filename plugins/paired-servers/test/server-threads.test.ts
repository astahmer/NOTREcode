import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { agentEvents, agentRun, agentSteer } from '@notrecode/agent-loop/contracts'
import { hostWhere } from '@notrecode/host-open/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsAccess } from '@notrecode/members/contracts'
import { presenceList } from '@notrecode/presence/contracts'
import { usageThreadRoutes } from '@notrecode/usage/contracts'
import { runsGet, runsList } from '@notrecode/runs/contracts'
import { temporaryDatabaseFile } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import {
  type MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  modelChangePartKind,
  ModelChanges,
  threadsCreate,
  type ThreadsEvent,
  threadsGet,
  threadsList,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Clock, Effect, Exit, Fiber, FileSystem, Layer, Option, Queue, Schedule, Scope, Stream } from 'effect'
import { webServerTurns } from '../src/contracts.ts'
import { pairedServersPlugin } from '../src/plugin.ts'
import { webServers } from '../src/contracts.ts'

/**
 * Fleet threads (plugins/paired-servers/README.md): installation A pairs installation B, and A's thread list
 * shows B's threads beside its own, read over B's real WebSocket transport with the token A keeps for it.
 */
const token = 'paired-owner-token'
const alias = 'secret:SERVER_B'
const owner = human('owner')
const tokens = new Map<string, Authenticated>([[token, { participant: owner.participant, scope: {} }]])

/** What B's agent loop, runs and members answer, as their contracts say: the forwarding is what these tests prove. */
const asked: Array<readonly [string, unknown]> = []
const bWork = definePlugin({
  id: 'fixture-b-work',
  version: '1.0.0',
  operations: [agentEvents, agentRun, agentSteer, runsList, threadsAccess, usageThreadRoutes, hostWhere, presenceList],
  setup: Effect.succeed([
    contribute(presenceList).impl({
      name: 'b',
      run: input =>
        Effect.sync(() => {
          asked.push([presenceList.id, input])
          return { thread: input.thread ?? '', state: 'attended' as const, watching: 1, watchers: [], heartbeatMillis: 10_000, ttlMillis: 30_000 }
        }),
    }),
    // B's whole feed: a text delta for a reader that did not ask for the steps alone, then a turn parked on an approval.
    contribute(agentEvents).impl({
      name: 'b',
      run: input =>
        Stream.concat(
          Stream.make(
            { _tag: 'Delivery' as const, cursor: 1, event: { _tag: 'TextDelta' as const, runId: 'run_1', threadId: 'thread_b', step: 1, delta: 'hm' } },
            {
              _tag: 'Delivery' as const,
              cursor: 2,
              event: { _tag: 'ApprovalNeeded' as const, runId: 'run_1', threadId: 'thread_b', step: 1, callId: 'c1', reason: 'Run ls /' },
            },
          ).pipe(Stream.filter(delivery => input.detail === undefined || delivery.event._tag !== 'TextDelta')),
          Stream.never,
        ),
    }),
    contribute(hostWhere).impl({
      name: 'b',
      run: () => Effect.succeed({ machine: 'b-host', folder: '/srv/b-proj', name: 'b-proj', editor: 'Zed' }),
    }),
    contribute(usageThreadRoutes).impl({
      name: 'b',
      run: () =>
        Effect.succeed({
          routes: [
            {
              account: 'claude-work',
              provider: 'claude-code',
              model: 'claude-code/opus',
              effort: null,
              firstAt: 1,
              lastAt: 2,
              calls: 3,
              turns: 1,
              turnRanges: [{ from: 1, to: 1 }],
            },
          ],
        }),
    }),
    contribute(agentRun).impl({
      name: 'b',
      run: input => Effect.sync(() => (asked.push([agentRun.id, input]), { runId: 'run_1', started: true, state: 'running' as const })),
    }),
    contribute(agentSteer).impl({
      name: 'b',
      run: input => Effect.sync(() => (asked.push([agentSteer.id, input]), { runId: input.runId, messageSeq: 2, delivered: 'next-step' as const })),
    }),
    contribute(runsList).impl({ name: 'b', run: input => Effect.sync(() => (asked.push([runsList.id, input]), [])) }),
    contribute(threadsAccess).impl({
      name: 'b',
      run: input =>
        Effect.succeed({
          thread: input.thread,
          org: null,
          visibility: 'private' as const,
          approvals: 'everyone' as const,
          createdBy: null,
          grants: [],
          rights: ['read' as const],
          enforced: true,
        }),
    }),
  ]),
})

/** A's own agent loop, runs and members: a call that names B's thread must never reach them. */
const aWork = definePlugin({
  id: 'fixture-a-work',
  version: '1.0.0',
  operations: [agentRun, agentSteer, runsList, runsGet, threadsAccess, usageThreadRoutes, hostWhere, presenceList],
  setup: Effect.succeed([
    contribute(presenceList).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(hostWhere).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(usageThreadRoutes).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(runsGet).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(agentRun).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(agentSteer).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(runsList).impl({ name: 'a', run: () => Effect.die('ran on A') }),
    contribute(threadsAccess).impl({ name: 'a', run: () => Effect.die('ran on A') }),
  ]),
})

const kernelOn = (plugins: Parameters<typeof makeKernelWithBus>[0], name: string) =>
  Effect.gen(function* () {
    const database = yield* Layer.build(SqlitePlatform.node({ filename: yield* temporaryDatabaseFile(`${name}.db`) }))
    return yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(database))
  })

/** B's transport on a port, in a scope the test closes to take B offline. */
const serveB = (kernel: KernelShape, port: number) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const running = yield* serve({
      expose: [
        threadsList.id,
        threadsFacts.id,
        threadsGet.id,
        messagesList.id,
        messagesWatch.id,
        messagesSend.id,
        agentRun.id,
        agentSteer.id,
        runsList.id,
        threadsAccess.id,
        usageThreadRoutes.id,
        hostWhere.id,
        agentEvents.id,
        presenceList.id,
        threadsWatch.id,
      ],
      port,
    }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)), Scope.provide(scope))

    return { url: running.url, port: Number(new URL(running.url).port), stop: Scope.close(scope, Exit.void) }
  })

const titles = (page: { readonly threads: ReadonlyArray<{ readonly title: string }> }) => page.threads.map(thread => thread.title)

const scenario = (
  title: string,
  body: (fleet: {
    readonly a: KernelShape
    readonly b: KernelShape
    readonly bServer: { readonly port: number; readonly stop: Effect.Effect<void> }
  }) => Effect.Effect<void, unknown, Scope.Scope | FileSystem.FileSystem>,
) =>
  it.live(
    title,
    () =>
      Effect.gen(function* () {
        asked.length = 0
        const b = yield* kernelOn([threadsPlugin, bWork], 'b')
        const bServer = yield* serveB(b, 0)
        const a = yield* kernelOn(
          [
            threadsPlugin,
            aWork,
            pairedServersPlugin({
              servers: [{ name: 'b', url: bServer.url, token: alias }],
              resolveSecret: ref => (ref === alias ? Effect.succeed(token) : Effect.fail({ message: `no secret ${ref}` })),
              links: { openTimeout: '1 second', retryAfter: '0 millis', listBudget: '500 millis', redial: '100 millis' },
            }),
          ],
          'a',
        )
        yield* body({ a, b, bServer })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

describe("fleet threads: a paired server's threads in this server's list", () => {
  scenario("lists B's threads beside A's own, as server:b/<id> with no project", ({ a, b }) =>
    Effect.gen(function* () {
      yield* a.invoke(threadsCreate, { title: 'Here on A' }).pipe(withInvocation(owner))
      const folder = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B', project: folder }).pipe(withInvocation(owner))
      assert.strictEqual((yield* b.invoke(threadsList, {}).pipe(withInvocation(owner))).threads[0]?.project, folder)
      const page = yield* a.invoke(threadsList, {}).pipe(withInvocation(owner))
      assert.sameMembers(titles(page), ['Here on A', 'There on B'])
      const remote = page.threads.find(thread => thread.title === 'There on B')
      assert.strictEqual(remote?.id, `server:b/${onB.id}`)
      assert.isNull(remote?.project ?? null, "B's folder means nothing here")
    }),
  )

  scenario('a thread started on B appears in the live list here, under its routable id', ({ a, b }) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ThreadsEvent>()
      yield* a.stream(threadsWatch, {}).pipe(
        Stream.provideService(CurrentInvocation, owner),
        Stream.runForEach(event => Queue.offer(events, event)),
        Effect.forkScoped,
      )
      assert.strictEqual((yield* Queue.take(events))._tag, 'Snapshot', "this server's own list opens the watch")
      // B's own watch starts a moment after this one: a thread started before it is in B's snapshot, which never replaces
      // this list. Start one until a change arrives (bounded), then check that change.
      const upserted = Effect.gen(function* () {
        const started = yield* b.invoke(threadsCreate, { title: 'Live on B' }).pipe(withInvocation(owner))
        const seen = yield* Queue.take(events).pipe(
          Effect.repeat({ until: each => each._tag === 'Upserted' && each.thread.id === `server:b/${started.id}` }),
          Effect.timeoutOption('1 second'),
        )

        return Option.map(seen, each => ({ each, started }))
      }).pipe(Effect.repeat({ until: Option.isSome, times: 10 }))
      const found = yield* upserted
      assert.isTrue(Option.isSome(found), "B's thread reached this list")
      const { each: event, started } = Option.getOrThrow(found)
      assert.isTrue(event._tag === 'Upserted')
      assert.deepStrictEqual(event._tag === 'Upserted' ? [event.thread.id, event.thread.project] : [], [`server:b/${started.id}`, null])
    }),
  )

  scenario('a reconnect resumes from its cursor: the changes made here and on B while away, without a snapshot', ({ a, b }) =>
    Effect.gen(function* () {
      const resumeCursor = (event: ThreadsEvent) => threadsWatch.resume?.cursor(event)
      const follow = (input: typeof threadsWatch.input.Type) =>
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<ThreadsEvent>()
          const fiber = yield* a.stream(threadsWatch, input).pipe(
            Stream.provideService(CurrentInvocation, owner),
            Stream.runForEach(event => Queue.offer(events, event)),
            Effect.forkScoped,
          )

          return { events, fiber }
        })
      const first = yield* follow({})
      let cursor: string | undefined
      const keep = (event: ThreadsEvent) => {
        cursor = resumeCursor(event) ?? cursor
        return event
      }
      assert.strictEqual(keep(yield* Queue.take(first.events))._tag, 'Snapshot')
      // B's watch starts a moment after this one: start threads on B until one arrives, so B's place is in the cursor.
      const linked = Effect.gen(function* () {
        const started = yield* b.invoke(threadsCreate, { title: 'Live on B' }).pipe(withInvocation(owner))
        return yield* Queue.take(first.events).pipe(
          Effect.map(keep),
          Effect.repeat({ until: each => each._tag === 'Upserted' && each.thread.id === `server:b/${started.id}` }),
          Effect.timeoutOption('1 second'),
        )
      }).pipe(Effect.repeat({ until: Option.isSome, times: 10 }))
      assert.isTrue(Option.isSome(yield* linked), "B's changes reach this list")
      yield* Fiber.interrupt(first.fiber)

      const hereWhileAway = yield* a.invoke(threadsCreate, { title: 'Made on A while away' }).pipe(withInvocation(owner))
      const thereWhileAway = yield* b.invoke(threadsCreate, { title: 'Made on B while away' }).pipe(withInvocation(owner))
      assert.isDefined(cursor)
      const resumed = yield* follow(threadsWatch.resume?.from({}, cursor ?? '') ?? {})
      const missed = new Set([hereWhileAway.id, `server:b/${thereWhileAway.id}`])
      const seen: Array<ThreadsEvent> = []
      yield* Queue.take(resumed.events).pipe(
        Effect.tap(event => Effect.sync(() => seen.push(event))),
        Effect.repeat({ until: () => [...missed].every(id => seen.some(event => event._tag === 'Upserted' && event.thread.id === id)) }),
        Effect.timeoutOption('5 seconds'),
      )
      assert.deepStrictEqual(
        seen.map(event => event._tag).filter(tag => tag === 'Snapshot' || tag === 'Gone'),
        [],
        'a resumed watch sends no snapshot',
      )
      assert.sameMembers(
        seen.flatMap(event => (event._tag === 'Upserted' && missed.has(event.thread.id) ? [event.thread.title] : [])),
        ['Made on A while away', 'Made on B while away'],
      )
    }),
  )

  scenario('a row from B reads its facts from B, with the host named', ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const id = `server:b/${onB.id}`
      const answer = yield* a.invoke(threadsFacts, { threads: [id] }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        answer.facts.map(fact => [fact.thread, fact.host]),
        [[id, 'b']],
      )
    }),
  )

  scenario("a caller not rooted at the owner never borrows the owner's pairing", ({ a, b }) =>
    Effect.gen(function* () {
      yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const page = yield* a.invoke(threadsList, {}).pipe(withInvocation(owner), Effect.provideService(CallerGrant, new Set([threadsList.id])))
      assert.deepStrictEqual(titles(page), [])
      const local = yield* a.invoke(threadsList, { localOnly: true }).pipe(withInvocation(owner))
      assert.deepStrictEqual(titles(local), [], 'localOnly leaves the paired servers out')
    }),
  )

  scenario('B going offline keeps its last rows and says so; B back answers fresh rows', ({ a, b, bServer }) =>
    Effect.gen(function* () {
      yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(titles(yield* a.invoke(threadsList, {}).pipe(withInvocation(owner))), ['There on B'])
      const before = yield* a.invoke(webServers, {})
      assert.strictEqual(before.servers[0]?.status, 'online')

      const stoppedAt = yield* Clock.currentTimeMillis
      yield* bServer.stop
      const offline = yield* a.invoke(threadsList, {}).pipe(withInvocation(owner))
      assert.deepStrictEqual(titles(offline), ['There on B'], 'the last-known row stays')
      const during = yield* a.invoke(webServers, {})
      assert.notStrictEqual(during.servers[0]?.status, 'online')
      assert.isAtLeast(during.servers[0]?.lastSeenAt ?? 0, stoppedAt, 'last answered is when the link dropped, not when it was dialed')

      yield* serveB(b, bServer.port)
      yield* b.invoke(threadsCreate, { title: 'Later on B' }).pipe(withInvocation(owner))
      // The client redials on its own backoff: read until its answer carries the new row (bounded, no fixed sleep).
      const back = yield* a.invoke(threadsList, {}).pipe(
        withInvocation(owner),
        Effect.filterOrFail(page => titles(page).includes('Later on B')),
        Effect.retry({ schedule: Schedule.spaced('100 millis'), times: 80 }),
      )
      assert.sameMembers(titles(back), ['There on B', 'Later on B'])
      assert.strictEqual((yield* a.invoke(webServers, {})).servers[0]?.status, 'online')
    }),
  )
})

const say = (kernel: KernelShape, thread: string, text: string) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(owner))

const textsOf = (event: MessagesEvent) =>
  (event._tag === 'Snapshot' ? event.messages : [event.message]).flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

describe("fleet threads: opening a paired server's thread here", () => {
  scenario('reads the thread and its messages from B, in ids this server routes', ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      yield* say(b, onB.id, 'hello from B')
      const id = `server:b/${onB.id}`
      const thread = yield* a.invoke(threadsGet, { thread: id }).pipe(withInvocation(owner))
      assert.deepStrictEqual([thread.id, thread.title, thread.project], [id, 'There on B', null])
      const page = yield* a.invoke(messagesList, { thread: id }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        page.messages.map(message => [message.thread, message.parts]),
        [[id, [{ _tag: 'Text', text: 'hello from B' }]]],
      )
    }),
  )

  scenario('says under an answer which machine gave it by the name that machine has here, read or live', ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const answered = (text: string) =>
        b
          .invoke(messagesSend, {
            thread: onB.id,
            parts: [
              {
                _tag: 'Extension',
                kind: modelChangePartKind,
                data: {
                  from: null,
                  to: { model: 'scripted/default', provider: 'scripted', effort: null },
                  reason: 'initial',
                  by: null,
                  detail: null,
                  runId: null,
                  via: { machine: 'b-host', account: 'work' },
                },
              },
              { _tag: 'Text', text },
            ],
          })
          .pipe(withInvocation(owner))
      const receipts = (messages: Parameters<typeof ModelChanges.changesOf>[0]) => ModelChanges.changesOf(messages).map(ModelChanges.receipt)
      const here = 'Answered on b · work · scripted/default'

      yield* answered('one')
      assert.deepStrictEqual(receipts((yield* b.invoke(messagesList, { thread: onB.id }).pipe(withInvocation(owner))).messages), [
        'Answered on b-host · work · scripted/default',
      ])
      const thread = `server:b/${onB.id}`
      assert.deepStrictEqual(receipts((yield* a.invoke(messagesList, { thread }).pipe(withInvocation(owner))).messages), [here])

      const events = yield* Queue.unbounded<MessagesEvent>()
      yield* a.stream(messagesWatch, { thread }).pipe(
        Stream.provideService(CurrentInvocation, owner),
        Stream.runForEach(event => Queue.offer(events, event)),
        Effect.forkScoped,
      )
      const shown = (event: MessagesEvent) => receipts(event._tag === 'Snapshot' ? event.messages : [event.message])
      assert.deepStrictEqual(shown(yield* Queue.take(events)), [here])
      yield* answered('two')
      assert.deepStrictEqual(shown(yield* Queue.take(events)), [here])
    }),
  )

  scenario('follows B live and resumes after B drops, without a gap or a repeat', ({ a, b, bServer }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      yield* say(b, onB.id, 'one')
      const events = yield* Queue.unbounded<MessagesEvent>()
      yield* a.stream(messagesWatch, { thread: `server:b/${onB.id}` }).pipe(
        Stream.provideService(CurrentInvocation, owner),
        Stream.runForEach(event => Queue.offer(events, event)),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(textsOf(yield* Queue.take(events)), ['one'])
      yield* say(b, onB.id, 'two')
      assert.deepStrictEqual(textsOf(yield* Queue.take(events)), ['two'])

      yield* bServer.stop
      yield* say(b, onB.id, 'three, while A could not hear')
      yield* serveB(b, bServer.port)
      yield* say(b, onB.id, 'four')
      const after = [...textsOf(yield* Queue.take(events))]
      while (!after.includes('four')) after.push(...textsOf(yield* Queue.take(events)))
      assert.deepStrictEqual(after, ['three, while A could not hear', 'four'])
    }),
  )

  scenario('a view opened while B is off shows its last screen, then continues once B answers', ({ a, b, bServer }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      yield* say(b, onB.id, 'one')
      const id = `server:b/${onB.id}`
      const follow = Effect.gen(function* () {
        const events = yield* Queue.unbounded<MessagesEvent>()
        yield* a.stream(messagesWatch, { thread: id }).pipe(
          Stream.provideService(CurrentInvocation, owner),
          Stream.runForEach(event => Queue.offer(events, event)),
          Effect.forkScoped,
        )

        return events
      })
      const first = yield* follow
      const opening = yield* Queue.take(first)
      assert.deepStrictEqual(textsOf(opening), ['one'])
      // A second page resumes after what it already has: its snapshot holds nothing, and must not shrink the last screen.
      const resumed = yield* Queue.unbounded<MessagesEvent>()
      yield* a.stream(messagesWatch, { thread: id, cursor: opening.cursor }).pipe(
        Stream.provideService(CurrentInvocation, owner),
        Stream.runForEach(event => Queue.offer(resumed, event)),
        Effect.forkScoped,
      )
      assert.deepStrictEqual(textsOf(yield* Queue.take(resumed)), [])

      yield* bServer.stop
      // A list read finds B gone, so the link stops waiting on it.
      yield* a.invoke(threadsList, {}).pipe(withInvocation(owner))
      const opened = yield* follow
      assert.deepStrictEqual(textsOf(yield* Queue.take(opened)), ['one'], 'the last screen, while B is off')

      yield* serveB(b, bServer.port)
      yield* say(b, onB.id, 'two')
      const next = [...textsOf(yield* Queue.take(opened))]
      while (!next.includes('two')) next.push(...textsOf(yield* Queue.take(opened)))
      assert.deepStrictEqual(next, ['two'], 'then B again, from where the screen ended')
    }),
  )

  scenario('refuses a caller that is not the owner before anything reaches B', ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const refused = yield* Effect.flip(
        a.invoke(threadsGet, { thread: `server:b/${onB.id}` }).pipe(withInvocation(owner), Effect.provideService(CallerGrant, new Set([threadsGet.id]))),
      )
      assert.strictEqual(refused._tag, 'OperationDenied')
    }),
  )
})

describe("fleet threads: acting on a paired server's thread", () => {
  scenario('a message sent here lands in B and shows in the live view', ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const id = `server:b/${onB.id}`
      const sent = yield* say(a, id, 'from A')
      assert.strictEqual(sent.thread, id)
      const there = yield* b.invoke(messagesList, { thread: onB.id }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        there.messages.map(message => message.parts),
        [[{ _tag: 'Text', text: 'from A' }]],
      )
    }),
  )

  scenario("runs and steers B's agent there, and reads back B's run in this server's ids", ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const id = `server:b/${onB.id}`
      const run = yield* a.invoke(agentRun, { threadId: id }).pipe(withInvocation(owner))
      assert.strictEqual(run.runId, 'server:b/run_1')
      const steered = yield* a.invoke(agentSteer, { runId: run.runId, text: 'also this' }).pipe(withInvocation(owner))
      assert.strictEqual(steered.runId, 'server:b/run_1')
      yield* a.invoke(runsList, { threadId: id }).pipe(withInvocation(owner))
      assert.deepStrictEqual(asked, [
        [agentRun.id, { threadId: onB.id }],
        [agentSteer.id, { runId: 'run_1', text: 'also this' }],
        [runsList.id, { threadId: onB.id }],
      ])
    }),
  )

  scenario('an operation B does not serve is refused in words that name B, not this server', ({ a }) =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(a.invoke(runsGet, { runId: 'server:b/run_1' }).pipe(withInvocation(owner)))
      assert.strictEqual(refused._tag, 'OperationDenied')
      assert.deepStrictEqual(refused._tag === 'OperationDenied' ? [refused.by, refused.reason] : [], ['b', 'b does not serve runs.get'])
    }),
  )

  scenario("names the account that paid for the thread's turns with the machine it is on", ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const answer = yield* a.invoke(usageThreadRoutes, { threadId: `server:b/${onB.id}` }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        answer.routes.map(route => [route.account, route.model, route.turns]),
        [['claude-work · b', 'claude-code/opus', 1]],
      )
    }),
  )

  scenario("the Where card names B as this machine calls it and B's folder, and offers no editor of this machine", ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const where = yield* a.invoke(hostWhere, { thread: `server:b/${onB.id}` }).pipe(withInvocation(owner))
      assert.deepStrictEqual(where, { machine: 'b', folder: '/srv/b-proj', name: 'b-proj', editor: null })
    }),
  )

  scenario("a turn waiting on B reaches this server's turn feed under B's thread id, without its deltas", ({ a }) =>
    Effect.gen(function* () {
      const steps = yield* a.stream(webServerTurns, {}).pipe(Stream.take(1), Stream.runCollect, withInvocation(owner))
      assert.deepStrictEqual(
        steps.map(step => [step._tag, step.threadId, step.runId]),
        [['ApprovalNeeded', 'server:b/thread_b', 'server:b/run_1']],
      )
    }),
  )

  scenario("who watches B's thread is one read of B's presence, not this server's reads of B's thread and runs", ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const view = yield* a.invoke(presenceList, { thread: `server:b/${onB.id}` }).pipe(withInvocation(owner))
      assert.deepStrictEqual([view.thread, view.state], [`server:b/${onB.id}`, 'attended'])
      assert.deepStrictEqual(asked, [[presenceList.id, { thread: onB.id }]])
    }),
  )

  scenario("B's own rights decide what the page offers", ({ a, b }) =>
    Effect.gen(function* () {
      const onB = yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
      const access = yield* a.invoke(threadsAccess, { thread: `server:b/${onB.id}` }).pipe(withInvocation(owner))
      assert.deepStrictEqual([access.thread, access.rights], [`server:b/${onB.id}`, ['read']])
    }),
  )
})

describe('fleet threads: a restart of this server while a paired one is off', () => {
  it.live(
    "keeps the paired server's last rows and when it last answered",
    () =>
      Effect.gen(function* () {
        const b = yield* kernelOn([threadsPlugin, bWork], 'b-restart')
        const bServer = yield* serveB(b, 0)
        yield* b.invoke(threadsCreate, { title: 'There on B' }).pipe(withInvocation(owner))
        const filename = yield* temporaryDatabaseFile('a-restart.db')
        const aOn = Effect.gen(function* () {
          const database = yield* Layer.build(SqlitePlatform.node({ filename }))
          return yield* makeKernelWithBus([
            threadsPlugin,
            aWork,
            pairedServersPlugin({
              servers: [{ name: 'b', url: bServer.url, token: alias }],
              resolveSecret: ref => (ref === alias ? Effect.succeed(token) : Effect.fail({ message: `no secret ${ref}` })),
              links: { openTimeout: '1 second', retryAfter: '0 millis', listBudget: '500 millis', redial: '100 millis' },
            }),
          ]).pipe(Effect.provideContext(database))
        })
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const a = yield* aOn

            return titles(yield* a.invoke(threadsList, {}).pipe(withInvocation(owner)))
          }),
        )
        assert.deepStrictEqual(first, ['There on B'])
        yield* bServer.stop

        // A fresh A on the same home: nothing in memory, B unreachable.
        const a = yield* aOn
        assert.deepStrictEqual(titles(yield* a.invoke(threadsList, {}).pipe(withInvocation(owner))), ['There on B'], 'the row survives the restart')
        const link = (yield* a.invoke(webServers, {})).servers[0]
        assert.notStrictEqual(link?.status, 'online')
        assert.isNotNull(link?.lastSeenAt ?? null, 'and so does when B last answered')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
