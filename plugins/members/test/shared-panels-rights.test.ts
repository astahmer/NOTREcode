import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import { threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { builtin } from '@notrecode/runtime'
import { exposureOf, defaultExposure, guestExposure, uiExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { sharePanel } from '@notrecode/runtime-contracts/shared-panels'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Option, Queue, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { agentOf, alice, bob, boot, type Calls, carol, dave, guest, root, scene } from './thread-scene.ts'

/** The values of a shared panel follow the thread they are set in: who reads it reads them, who may post in it sets them. */
const counter = builtin({
  id: 'counter',
  description: 'Shares a counter.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  plugins: () => [
    definePlugin({
      id: 'counter',
      version: '1.0.0',
      operations: [],
      setup: Effect.succeed(sharePanel({ kind: 'counter', plugin: 'counter', value: Schema.Int })),
    }),
  ],
})
const withCounter = { own: [counter] }

const at = (thread: string) => ({ thread, kind: 'counter', id: 'votes' })
const decodePanels = Schema.decodeUnknownEffect(Schema.Struct({ panels: Schema.Array(Schema.Struct({ values: Schema.Record(Schema.String, Schema.Json) })) }))
const setTo = (made: Calls, who: Invocation, thread: string, count: number) =>
  made.said(who, 'sharedPanels.set', { ...at(thread), changes: [{ key: 'count', value: count }], write: { client: who.participant.id, count } })
/** The agent's own value, as `sharedPanels.change` sets it; `owner` is a thread, a project, or `{}` for the installation's. */
const changeTo = (made: Calls, who: Invocation, owner: { readonly thread?: string; readonly project?: string }, count: number) =>
  made.said(who, 'sharedPanels.change', { ...owner, kind: 'counter', id: 'votes', changes: [{ key: 'agent/count', value: count, revision: 0 }] })
const valuesFor = (made: Calls, who: Invocation, thread: string) =>
  made.read(who, 'sharedPanels.get', { thread }).pipe(
    Effect.flatMap(decodePanels),
    Effect.map(({ panels }) => panels.map(({ values }) => values)),
  )
/** What a view hears until `count` elements came, or how it was refused. */
const heard = (made: Calls, who: Invocation, thread: string, count: number, started?: Deferred.Deferred<void>) =>
  made.kernel.streamEncoded('sharedPanels.watch', at(thread)).pipe(
    Stream.tap(() => (started === undefined ? Effect.void : Deferred.succeed(started, undefined))),
    Stream.take(count),
    Stream.runCollect,
    Effect.match({ onSuccess: all => JSON.stringify(all), onFailure: ({ _tag }) => _tag }),
    withInvocation(who),
  )

/** Who else looks at the panel, as the first list a view hears, or how it was refused. */
const looked = (made: Calls, who: Invocation, thread: string) =>
  made.kernel
    .streamEncoded('sharedPanels.look', { ...at(thread), session: `look-${who.participant.id}`.padEnd(8, '-').slice(0, 64) })
    .pipe(Stream.take(1), Stream.runCollect, Effect.match({ onSuccess: all => JSON.stringify(all), onFailure: ({ _tag }) => _tag }), withInvocation(who))

const People = Schema.Struct({ _tag: Schema.Literal('People'), people: Schema.Array(Schema.Struct({ session: Schema.String })) })
const peopleOf = Schema.decodeUnknownOption(People)

/** Every list of who looks that one view hears, as their sessions, for as long as the test lasts. */
const listen = (made: Calls, who: Invocation, thread: string, id: string, session: string) =>
  Effect.gen(function* () {
    const lists = yield* Queue.unbounded<ReadonlyArray<string>>()
    yield* made.kernel.streamEncoded('sharedPanels.look', { thread, kind: 'counter', id, session }).pipe(
      Stream.runForEach(element =>
        Option.match(peopleOf(element), {
          onNone: () => Effect.void,
          onSome: list =>
            Queue.offer(
              lists,
              list.people.map(each => each.session),
            ),
        }),
      ),
      Effect.catchCause(cause => Queue.offer(lists, [`failed:${String(cause)}`])),
      withInvocation(who),
      Effect.forkScoped,
    )
    let last: ReadonlyArray<string> | undefined
    /** The next list that holds just `sessions`, in any order, past the ones before it; it names the last one heard if none comes. */
    const until = (sessions: ReadonlyArray<string>) =>
      Queue.take(lists).pipe(
        Effect.tap(list => Effect.sync(() => (last = list))),
        Effect.repeat({ until: list => [...list].sort().join() === [...sessions].sort().join() }),
        Effect.timeoutOption('10 seconds'),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.die(`${session} never heard [${sessions.join()}]; last heard [${last?.join() ?? 'nothing'}]`),
            onSome: Effect.succeed,
          }),
        ),
      )

    return { until }
  })

/**
 * A call through the server's own door, as a page or a guest's browser makes it: the server serves what a full client
 * gets (`@default` and `@ui`), and a guest's credential carries the `@guest` ceiling, as web-auth gives it.
 */
const throughTheServer = (made: Calls, operation: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const operations = yield* made.kernel.operations
    const tokens = new Map<string, Authenticated>([
      ['page-token', { participant: alice.participant, scope: {} }],
      ['guest-token', { participant: guest.participant, scope: {}, ceiling: new Set(exposureOf({ expose: [guestExposure], operations })) }],
    ])
    const server = yield* serve({ expose: exposureOf({ expose: [defaultExposure, uiExposure], operations }) }).pipe(
      Effect.provideService(Kernel, made.kernel),
      Effect.provide(layerStaticTokens(tokens)),
    )
    const post = (token: string) =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient
        const response = yield* client.execute(
          HttpClientRequest.post(`${server.url}/invoke/${operation}`).pipe(
            HttpClientRequest.bodyText(JSON.stringify(body), 'application/json'),
            HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
          ),
        )

        return { status: response.status, body: JSON.stringify(yield* response.json) }
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie)

    return { page: post('page-token'), guest: post('guest-token') }
  })

// The first case pays the cold start of the runtime, as in thread-content.test.ts.
describe('the values of a shared panel follow the rights on their thread', { timeout: 30_000 }, () => {
  it.live('whoever may only read the thread gets the values and sets none', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        assert.include(yield* setTo(made, alice, thread, 1), '"saved":true')
        for (const [name, who] of [
          ['viewer', bob],
          ['guest of this thread', guest],
        ] as const) {
          assert.deepStrictEqual(yield* valuesFor(made, who, thread), [{ count: 1 }], name)
          assert.include(yield* heard(made, who, thread, 1), '"count"', name)
          assert.include(yield* looked(made, who, thread), '"People"', `${name} sees who looks`)
          assert.strictEqual(yield* setTo(made, who, thread, 9), 'OperationDenied', name)
        }
        assert.deepStrictEqual(yield* valuesFor(made, alice, thread), [{ count: 1 }], 'nothing was set')
      }),
      withCounter,
    ),
  )

  it.live('with presence on, everybody who may read the thread is shown among who looks, by default', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        for (const [name, who] of [
          ['owner', alice],
          ['viewer', bob],
          ['guest of this thread', guest],
        ] as const) {
          assert.include(yield* looked(made, who, thread), `"session":"look-${who.participant.id}`, `${name} is among who looks`)
        }
      }),
      // Presence comes on once the installation has people; this scratch one is turned on by hand.
      { own: [counter], settings: { presence: {} } },
    ),
  )

  it.live('who goes Invisible leaves every panel they look at at once, without moving there, and comes back by moving again', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        const bobsVotes = yield* listen(made, bob, thread, 'votes', 'bob-laptop')
        const bobsPoll = yield* listen(made, bob, thread, 'poll', 'bob-laptop-2')
        yield* listen(made, alice, thread, 'votes', 'alice-laptop')
        yield* listen(made, alice, thread, 'poll', 'alice-phone-1')
        yield* bobsVotes.until(['bob-laptop', 'alice-laptop'])
        yield* bobsPoll.until(['bob-laptop-2', 'alice-phone-1'])
        assert.include(yield* made.said(alice, 'sharedPanels.show', { ...at(thread), session: 'alice-laptop', at: { point: { x: 1, y: 2 } } }), '"shown":true')

        // Her status changes in the header: she makes no move on either panel.
        assert.notStrictEqual(yield* made.said(alice, 'presence.setStatus', { status: 'invisible' }), 'failed')
        yield* bobsVotes.until(['bob-laptop'])
        yield* bobsPoll.until(['bob-laptop-2'])

        // Visible again, she comes back with her next move on a panel.
        yield* made.said(alice, 'presence.setStatus', { status: 'visible' })
        assert.include(yield* made.said(alice, 'sharedPanels.show', { ...at(thread), session: 'alice-laptop', at: null }), '"shown":true')
        yield* bobsVotes.until(['bob-laptop', 'alice-laptop'])
      }).pipe(Effect.scoped),
      { own: [counter], settings: { presence: {} } },
    ),
  )

  it.live('who hides where they are through the older visibility call leaves the panel at once too', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        const bobs = yield* listen(made, bob, thread, 'votes', 'bob-laptop')
        yield* listen(made, alice, thread, 'votes', 'alice-laptop')
        yield* bobs.until(['bob-laptop', 'alice-laptop'])
        assert.notStrictEqual(yield* made.said(alice, 'presence.setVisibility', { where: false }), 'failed')
        yield* bobs.until(['bob-laptop'])
      }).pipe(Effect.scoped),
      { own: [counter], settings: { presence: {} } },
    ),
  )

  it.live('a page or a guest that calls the operation removing who hid is refused at the server, and nobody leaves the panel', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        const bobs = yield* listen(made, bob, thread, 'votes', 'bob-laptop')
        yield* listen(made, alice, thread, 'votes', 'alice-laptop')
        yield* bobs.until(['bob-laptop', 'alice-laptop'])
        const door = yield* throughTheServer(made, 'sharedPanels.seenChanged', {})
        for (const [name, call] of [
          ['a page', door.page],
          ['a guest', door.guest],
        ] as const) {
          const refused = yield* call
          assert.strictEqual(refused.status, 403, name)
          assert.include(refused.body, '"_tag":"OperationDenied"', name)
          assert.include(refused.body, '"by":"transport"', name)
          assert.include(refused.body, 'sharedPanels.seenChanged is not exposed by this server', name)
        }
        // Alice is still among who looks: a view opened now hears her.
        const daves = yield* listen(made, dave, thread, 'votes', 'dave-laptop')
        yield* daves.until(['bob-laptop', 'alice-laptop', 'dave-laptop'])
      }).pipe(Effect.scoped),
      { own: [counter], settings: { presence: {} } },
    ),
  )

  it.live('a reader who hides where they are is not among who looks, and a guest’s place reaches nobody who cannot read the thread', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        assert.notStrictEqual(yield* made.said(bob, 'presence.setStatus', { status: 'hide-where' }), 'failed')
        const alices = yield* listen(made, alice, thread, 'votes', 'alice-laptop')
        yield* alices.until(['alice-laptop'])
        const bobs = yield* listen(made, bob, thread, 'votes', 'bob-laptop')
        // Bob hears who looks, and is not among them: the next list Alice hears holds the guest and not him.
        yield* bobs.until(['alice-laptop'])
        const guests = yield* listen(made, guest, thread, 'votes', 'guest-phone-1')
        yield* alices.until(['alice-laptop', 'guest-phone-1'])
        yield* guests.until(['alice-laptop', 'guest-phone-1'])
        assert.include(yield* made.said(bob, 'sharedPanels.show', { ...at(thread), session: 'bob-laptop', at: { point: { x: 5, y: 5 } } }), '"shown":false')

        assert.include(yield* made.said(guest, 'sharedPanels.show', { ...at(thread), session: 'guest-phone-1', at: { point: { x: 1, y: 2 } } }), '"shown":true')
        // Somebody who cannot read the thread hears nobody, so no guest's place reaches them.
        assert.strictEqual(yield* looked(made, carol, thread), 'OperationDenied')
        assert.strictEqual(yield* made.said(carol, 'sharedPanels.show', { ...at(thread), session: 'guest-phone-1', at: null }), 'OperationDenied')
      }).pipe(Effect.scoped),
      { own: [counter], settings: { presence: {} } },
    ),
  )

  it.live('whoever cannot read the thread gets no value and sets none', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.secret.id
        assert.include(yield* setTo(made, alice, thread, 1), '"saved":true')
        for (const [name, who] of [
          ['member', dave],
          ['agent of a member', agentOf(dave)],
          ['viewer', bob],
          ['no organization', carol],
          ['guest of another thread', guest],
        ] as const) {
          assert.strictEqual(yield* made.said(who, 'sharedPanels.get', { thread }), 'OperationDenied', name)
          assert.strictEqual(yield* heard(made, who, thread, 1), 'OperationDenied', name)
          assert.strictEqual(yield* looked(made, who, thread), 'OperationDenied', `${name} sees nobody`)
          assert.strictEqual(yield* made.said(who, 'sharedPanels.show', { ...at(thread), session: 'a-session', at: null }), 'OperationDenied', name)
          assert.strictEqual(yield* setTo(made, who, thread, 9), 'OperationDenied', name)
        }
      }),
      withCounter,
    ),
  )

  it.live('whoever may post in the thread reads and sets, also with a right on this one thread and no organization', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'carol', rights: ['read', 'queue'] }).pipe(withInvocation(root))
        let count = 0
        for (const [name, who] of [
          ['creator', alice],
          ['member', dave],
          ['no organization', carol],
        ] as const) {
          const started = yield* Deferred.make<void>()
          const view = yield* Effect.forkScoped(heard(made, who, thread, 2, started))
          yield* Deferred.await(started)
          count += 1
          assert.include(yield* setTo(made, who, thread, count), '"saved":true', name)
          assert.include(yield* Fiber.join(view), `"value":${count}`, `${name} hears the change`)
          assert.deepStrictEqual(yield* valuesFor(made, who, thread), [{ count }], name)
        }
      }),
      withCounter,
    ),
  )

  it.live('the edit right alone sets the shared panels and sends no message to the agents', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'carol', rights: ['read', 'edit'] }).pipe(withInvocation(root))
        const runsBefore = yield* made.said(root, 'runs.list', { threadId: thread })
        assert.include(yield* setTo(made, carol, thread, 3), '"saved":true', 'an editor sets the panel')
        assert.deepStrictEqual(yield* valuesFor(made, carol, thread), [{ count: 3 }])
        // The agent reads what an editor changed only in a turn that already runs (hear.ts, agent.context.inject): a set starts none.
        assert.strictEqual(yield* made.said(root, 'runs.list', { threadId: thread }), runsBefore, 'a change to a panel starts no turn of the agent')
        assert.strictEqual(
          yield* made.said(carol, 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'ship it' }] }),
          'OperationDenied',
          'an editor sends no message',
        )
      }),
      withCounter,
    ),
  )

  it.live('read and queue, a guest included, still set the shared panels, and their access reports edit, so nothing offers Ask to edit', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'carol', rights: ['read', 'queue'] }).pipe(withInvocation(root))
        yield* made.kernel.invoke(threadsShare, { thread, with: 'guest:inv_a:*', rights: ['read', 'queue'] }).pipe(withInvocation(root))
        let count = 0
        for (const [name, who] of [
          ['a person', carol],
          ['a guest', guest],
        ] as const) {
          count += 1
          assert.include(yield* setTo(made, who, thread, count), '"saved":true', `${name} with queue sets the panel`)
          // The kit offers Ask to edit only when the rights threads.access reports lack edit (`mayWrite`): queue covers it.
          assert.include(yield* made.said(who, 'threads.access', { thread }), '"edit"', `${name} with queue is reported as able to edit`)
        }
      }),
      withCounter,
    ),
  )

  it.live('taking the edit right back refuses the next set, also from a panel already open', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.secret.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'carol', rights: ['read', 'edit'] }).pipe(withInvocation(alice))
        const started = yield* Deferred.make<void>()
        // Three elements: the first values, the editor's own set, and one that never comes, as the right ends the panel first.
        const view = yield* Effect.forkScoped(heard(made, carol, thread, 3, started))
        yield* Deferred.await(started)
        assert.include(yield* setTo(made, carol, thread, 1), '"saved":true', 'the editor sets the panel while the right stands')
        yield* made.kernel.invoke(threadsUnshare, { thread, with: 'carol' }).pipe(withInvocation(alice))
        assert.notInclude(yield* setTo(made, carol, thread, 2), '"saved":true', 'the next set after the right is taken is refused')
        assert.strictEqual(yield* Fiber.join(view), 'OperationDenied', 'the open panel ends when the right is taken')
      }),
      withCounter,
    ),
  )

  it.live("a project's panel follows the roles in the project; the installation's is only for whoever manages it", () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const write = (who: Invocation, owner: { readonly project?: string }, count: number) =>
          made.said(who, 'sharedPanels.set', {
            ...owner,
            kind: 'counter',
            id: 'votes',
            changes: [{ key: 'count', value: count }],
            write: { client: who.participant.id, count },
          })
        const look = (who: Invocation, owner: { readonly project?: string }) =>
          made.kernel
            .streamEncoded('sharedPanels.watch', { ...owner, kind: 'counter', id: 'votes' })
            .pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.match({ onSuccess: all => JSON.stringify(all), onFailure: ({ _tag }) => _tag }),
              withInvocation(who),
            )
        const project = { project: 'garden' }
        assert.include(yield* write(alice, project, 1), '"saved":true', 'a member of the project')
        assert.include(yield* look(dave, project), '"value":1', 'another member reads it')
        for (const [name, who] of [
          ['no organization', carol],
          ['guest', guest],
        ] as const) {
          assert.strictEqual(yield* look(who, project), 'OperationDenied', name)
          assert.strictEqual(yield* write(who, project, 9), 'OperationDenied', name)
        }

        const installation = {}
        assert.include(yield* write(root, installation, 1), '"saved":true', 'the owner of the installation')
        assert.include(yield* look(root, installation), '"value":1', 'the owner reads it')
        for (const [name, who] of [
          ['member', alice],
          ['viewer', bob],
          ['no organization', carol],
          ['guest', guest],
        ] as const) {
          assert.strictEqual(yield* look(who, installation), 'OperationDenied', name)
          assert.strictEqual(yield* made.said(who, 'sharedPanels.get', installation), 'OperationDenied', name)
          assert.strictEqual(yield* write(who, installation, 9), 'OperationDenied', name)
        }
        assert.strictEqual(yield* made.said(alice, 'sharedPanels.get', { thread: made.shared.id, project: 'garden' }), 'InvalidInput', 'one owner a call')
      }),
      withCounter,
    ),
  )

  it.live('an open panel ends when the right to read its thread is taken', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.secret.id
        yield* made.kernel.invoke(threadsShare, { thread, with: 'dave', rights: ['read'] }).pipe(withInvocation(alice))
        const started = yield* Deferred.make<void>()
        const view = yield* Effect.forkScoped(heard(made, dave, thread, 2, started))
        yield* Deferred.await(started)
        yield* made.kernel.invoke(threadsUnshare, { thread, with: 'dave' }).pipe(withInvocation(alice))
        assert.strictEqual(yield* Fiber.join(view), 'OperationDenied')
      }),
      withCounter,
    ),
  )

  it.live("an agent's change needs the same right as a person's set: on the thread, the installation's panel, and none on a deleted thread", () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const thread = made.shared.id
        for (const [name, who] of [
          ['viewer', bob],
          ['agent of a viewer', agentOf(bob)],
          ['guest of this thread', guest],
          ['agent of the guest', agentOf(guest)],
        ] as const)
          assert.strictEqual(yield* changeTo(made, who, { thread }, 9), 'OperationDenied', name)
        assert.strictEqual(yield* made.said(dave, 'sharedPanels.compact', { ...at(thread), panel: 'votes', seq: 1, confirm: true }), 'OperationDenied')
        assert.strictEqual(yield* made.said(bob, 'sharedPanels.compact', { ...at(thread), panel: 'votes', seq: 1, confirm: true }), 'OperationDenied')
        assert.strictEqual(
          yield* made.said(bob, 'sharedPanels.restore', { ...at(thread), panel: 'votes', seq: 1 }),
          'OperationDenied',
          'a reader cannot restore a panel',
        )
        assert.strictEqual(
          yield* made.said(bob, 'sharedPanels.revertRun', { ...at(thread), panel: 'votes', runId: 'run-1' }),
          'OperationDenied',
          'a reader cannot revert a run',
        )
        assert.deepStrictEqual(yield* valuesFor(made, alice, thread), [], 'nothing was changed')
        assert.include(yield* changeTo(made, agentOf(alice), { thread }, 1), '"saved":true', 'the agent of who may post')

        for (const [name, who] of [
          ['member', alice],
          ['agent of a member', agentOf(alice)],
          ['viewer', bob],
        ] as const)
          assert.strictEqual(yield* changeTo(made, who, {}, 9), 'OperationDenied', `${name} on the installation's panel`)
        assert.include(yield* changeTo(made, root, {}, 1), '"saved":true', 'the owner of the installation')

        const gone = made.secret.id
        assert.include(yield* setTo(made, alice, gone, 1), '"saved":true')
        yield* made.kernel.invoke(threadsArchive, { thread: gone }).pipe(withInvocation(root))
        yield* made.kernel.invoke(threadsDelete, { threads: [gone], confirm: true }).pipe(withInvocation(root))
        for (const [name, who] of [
          ['creator', alice],
          ['agent of the creator', agentOf(alice)],
        ] as const) {
          assert.strictEqual(yield* setTo(made, who, gone, 9), 'OperationDenied', `${name} sets nothing on a deleted thread`)
          assert.strictEqual(yield* changeTo(made, who, { thread: gone }, 9), 'OperationDenied', `${name} changes nothing there either`)
        }
      }),
      withCounter,
    ),
  )
})

describe('sharedPanels.undo follows the rights of change', () => {
  it.live('checks who may change a panel on the installation', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const owner = {}
        const undo = (who: Invocation) => made.said(who, 'sharedPanels.undo', { ...owner, kind: 'counter', id: 'votes', panel: 'votes', revision: 1 })
        assert.include(yield* changeTo(made, root, owner, 1), '"saved":true')
        for (const who of [alice, agentOf(alice), bob, guest]) {
          assert.strictEqual(yield* changeTo(made, who, owner, 9), 'OperationDenied')
          assert.strictEqual(yield* undo(who), 'OperationDenied')
        }
        assert.include(yield* undo(root), '"saved":true')
      }),
      withCounter,
    ),
  )

  it.live('checks who may change a panel on the thread', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const owner = { thread: made.shared.id }
        const writer = agentOf(alice)
        const undo = (who: Invocation) => made.said(who, 'sharedPanels.undo', { ...owner, kind: 'counter', id: 'votes', panel: 'votes', revision: 1 })
        assert.include(yield* changeTo(made, writer, owner, 1), '"saved":true')
        for (const who of [bob, agentOf(bob), guest, agentOf(guest)]) {
          assert.strictEqual(yield* changeTo(made, who, owner, 9), 'OperationDenied')
          assert.strictEqual(yield* undo(who), 'OperationDenied')
        }
        assert.include(yield* undo(writer), '"saved":true')
      }),
      withCounter,
    ),
  )
})

describe('sharedPanels.revertRun follows the rights of change', () => {
  it.live('checks who may change a panel on the installation', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const owner = {}
        const run = agentOf(root)
        const revertRun = (who: Invocation) =>
          made.said(who, 'sharedPanels.revertRun', { ...owner, kind: 'counter', id: 'votes', panel: 'votes', runId: run.correlationId })
        assert.include(yield* changeTo(made, run, owner, 1), '"saved":true')
        for (const who of [alice, agentOf(alice), bob, guest]) {
          assert.strictEqual(yield* changeTo(made, who, owner, 9), 'OperationDenied')
          assert.strictEqual(yield* revertRun(who), 'OperationDenied')
        }
        assert.include(yield* revertRun(root), '"reverted":["agent/count"]')
      }),
      withCounter,
    ),
  )

  it.live('checks who may change a panel on the thread', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const owner = { thread: made.shared.id }
        const run = agentOf(alice)
        const revertRun = (who: Invocation) =>
          made.said(who, 'sharedPanels.revertRun', { ...owner, kind: 'counter', id: 'votes', panel: 'votes', runId: run.correlationId })
        assert.include(yield* changeTo(made, run, owner, 1), '"saved":true')
        for (const who of [bob, agentOf(bob), guest, agentOf(guest)]) {
          assert.strictEqual(yield* changeTo(made, who, owner, 9), 'OperationDenied')
          assert.strictEqual(yield* revertRun(who), 'OperationDenied')
        }
        assert.include(yield* revertRun(alice), '"reverted":["agent/count"]')
      }),
      withCounter,
    ),
  )
})
