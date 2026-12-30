import { assert, describe, it } from '@effect/vitest'
import type { Invocation } from '@notrecode/kernel/invocation'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { agentOf, alice, bob, boot, type Calls, carol, dave, guest, job, root, scene } from './thread-scene.ts'

/** What a thread reaches outside itself: its browser, its chat mirror, its pull request, its landing, its mail. */
type Call = readonly [operation: string, input: Schema.Json]
const forDave: Invocation = { ...job, participant: { ...job.participant, onBehalfOf: dave.participant } }
const did = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'

/** Every call that was answered otherwise than expected. An answer that is not the guard's is the operation's own: it was let through. */
const refused = (made: Calls, who: Invocation, all: ReadonlyArray<Call>, expected: boolean, name: string) =>
  Effect.gen(function* () {
    const answers = yield* Effect.forEach(all, ([operation, input]) => Effect.map(made.said(who, operation, input), answer => ({ operation, answer })))
    const wrong = answers.filter(({ answer }) => answer === 'InvalidInput' || answer === 'ResolutionError' || (answer === 'OperationDenied') !== expected)
    assert.deepStrictEqual(wrong, [], name)
  })
const strangers = [
  ['member', dave],
  ['viewer', bob],
  ['agent of a member', agentOf(dave)],
  ['job of a member', forDave],
  ['no organization', carol],
  ['guest', guest],
] as const
const readers = [
  ['viewer', bob],
  ['guest', guest],
] as const

const Ends = Schema.Array(Schema.Struct({ title: Schema.NullOr(Schema.String) }))

const pull = (threadId: string, number: number, gh = '/nowhere/gh') => ({ repo: 'acme/table', number, threadId, gh })
const openPull = {
  state: 'OPEN',
  isDraft: false,
  title: 'Add a table',
  url: 'https://github.com/acme/table/pull/1',
  reviewDecision: 'REVIEW_REQUIRED',
  mergeStateStatus: 'CLEAN',
  headRefOid: 'aaaaaaa1111',
  statusCheckRollup: [],
  comments: [],
  reviews: [],
}
/** A `gh` that knows one open pull request and calls nothing outside; shell builtins only. */
const fakeGh = `#!/bin/sh\n[ "$1 $2" = "pr view" ] && printf '%s\\n' '${JSON.stringify(openPull)}'\nexit 0\n`
const steering = (id: string): ReadonlyArray<Call> => [
  ['browser.click', { threadId: id, ref: 'e1' }],
  ['browser.fill', { threadId: id, ref: 'e1', value: 'words' }],
  ['browser.history', { threadId: id, step: 'reload' }],
  ['browser.tab', { threadId: id, action: 'new' }],
  ['browser.viewport', { threadId: id, width: 390, height: 844 }],
  ['browser.input', { threadId: id, viewer: 'panel', number: 1, events: [] }],
  ['browser.hold', { threadId: id, held: false }],
  ['browser.close', { threadId: id }],
  ['chatBridge.catchUp', { thread: id, through: 'none', action: 'dismiss' }],
  ['accounts.useForThread', { thread: id, account: 'none' }],
  ['agent.external.sessions.wake', { threadId: id, confirm: false }],
  ['prSteward.watch', pull(id, 3)],
]
const opening = (id: string): ReadonlyArray<Call> => [['browser.navigate', { threadId: id, url: 'http://127.0.0.1:1/' }]]
const managing = (id: string): ReadonlyArray<Call> => [
  ['chatBridge.pause', { thread: id }],
  ['chatBridge.resume', { thread: id }],
  ['chatBridge.route', { thread: id, model: '' }],
  ['chatBridge.bind', { thread: id }],
  ['chatBridge.move', { thread: id, channel: '1' }],
  ['chatBridge.unbind', { thread: id }],
  [
    'hosting.export',
    { resource: `notre://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/thread/${id}`, to: { installation: did, url: 'https://nowhere.invalid' } },
  ],
]
const withReach = {
  also: [
    'agent-browser',
    'chat-bridge',
    'federation',
    'ai-accounts',
    'annotations',
    'agent-runtimes',
    'pr-steward',
    'thread-notify',
    'agent-mail',
    'leftovers',
    'integration-queue',
  ],
  inProject: true,
  settings: { 'ai-accounts': {} },
}

// The first case pays the cold start of the runtime, which took over 10 s on a busy worker (2026-12-26).
describe('what a thread reaches outside itself follows the rights in that thread', { timeout: 30_000 }, () => {
  // One person each: every call is asked for real.
  for (const [name, who] of [...strangers, ...readers])
    it.live(`whoever cannot read the thread, or only reads it, uses none of it: ${name}`, () =>
      boot(
        Effect.gen(function* () {
          const made = yield* scene
          const { id } = readers.some(([reader]) => reader === name) ? made.shared : made.secret
          yield* refused(made, who, [...steering(id), ...opening(id), ...managing(id)], true, name)
        }),
        withReach,
      ),
    )

  it.live('whoever may steer or manage it does, and the server closes the browser of a thread for nobody', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        yield* refused(made, dave, steering(made.shared.id), false, 'member')
        yield* refused(made, alice, [...steering(made.secret.id), ...managing(made.secret.id)], false, 'creator')
        yield* refused(
          made,
          job,
          [
            ['browser.close', { threadId: made.secret.id }],
            ['browser.close', { threadId: 'gone' }],
          ],
          false,
          'job',
        )
      }),
      withReach,
    ),
  )

  it.live('the account of its next turn and what the caller annotated in it are read by whoever reads the thread', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const reading = (id: string): ReadonlyArray<Call> => [
          ['accounts.next', { thread: id }],
          ['annotations.sent', { threadId: id }],
        ]
        for (const [name, who] of strangers) yield* refused(made, who, reading(made.secret.id), true, name)
        for (const [name, who] of [...readers, ['member', dave]] as const) yield* refused(made, who, reading(made.shared.id), false, name)
        yield* refused(made, alice, reading(made.secret.id), false, 'creator')
        // The account ring of the page names no thread.
        yield* refused(made, dave, [['accounts.next', {}]], false, 'member')
      }),
      withReach,
    ),
  )

  it.live('a pull request steward is checked, stopped and merged by the rights in its thread', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const gh = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-words-gh-' }), 'gh')
      yield* fs.writeFileString(gh, fakeGh)
      yield* fs.chmod(gh, 0o755)
      yield* boot(
        Effect.gen(function* () {
          const made = yield* scene
          const { read, secret, shared } = made
          yield* read(root, 'prSteward.watch', pull(secret.id, 1, gh))
          yield* read(root, 'prSteward.watch', pull(shared.id, 2, gh))
          const on = (number: number): ReadonlyArray<Call> =>
            ['prSteward.check', 'prSteward.stop'].map(operation => [operation, { id: `acme/table#${number}` }])
          const merge = (number: number): Call => ['prSteward.merge', { id: `acme/table#${number}`, approved: true }]
          for (const [name, who] of strangers) yield* refused(made, who, [...on(1), merge(1)], true, name)
          for (const [name, who] of readers) yield* refused(made, who, [...on(2), merge(2)], true, name)
          yield* refused(made, dave, [...on(2), merge(2), ...on(9)], false, 'member')
          yield* refused(made, alice, on(1), false, 'creator')
        }),
        withReach,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('notices of a thread go to one the caller may steer, and mail to one the sender may post in', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { secret, shared } = made
        const to = (threadId: string, subscriberThreadId: string): Call => ['threads.subscribe', { threadId, subscriberThreadId }]
        yield* refused(made, dave, [to(secret.id, shared.id), to(shared.id, secret.id)], true, 'member')
        yield* refused(made, bob, [to(shared.id, shared.id)], true, 'viewer')
        yield* refused(made, dave, [to(shared.id, shared.id), ['threads.unsubscribe', { threadId: secret.id, subscriberThreadId: shared.id }]], false, 'member')
        yield* refused(made, dave, [['threads.unsubscribe', { threadId: shared.id, subscriberThreadId: secret.id }]], true, 'member')

        const words = 'a parcel for the secret table'
        for (const [, who] of strangers) yield* made.said(who, 'agents.send', { to: `thread:${secret.id}`, body: words, wake: false })
        assert.notInclude(yield* made.said(root, 'messages.list', { thread: secret.id }), words)
        yield* made.said(dave, 'agents.send', { to: `thread:${shared.id}`, body: words, wake: false })
        assert.include(yield* made.said(root, 'messages.list', { thread: shared.id }), words)
      }),
      withReach,
    ),
  )

  it.live('the threads a thread hears and is heard by are listed to whoever may read them', () =>
    boot(
      Effect.gen(function* () {
        const made = yield* scene
        const { secret, shared } = made
        const other = yield* made.threadOf(dave, 'Other')
        const hidden = yield* made.threadOf(alice, 'Hidden')
        yield* made.read(alice, 'threads.unshare', { thread: hidden.id })
        for (const [threadId, subscriberThreadId] of [
          [shared.id, secret.id],
          [shared.id, other.id],
          // The other way round, on another thread: two threads never hear each other.
          [hidden.id, shared.id],
        ] as const)
          yield* made.read(root, 'threads.subscribe', { threadId, subscriberThreadId })
        const listed = (who: Invocation) =>
          made.read(who, 'threads.subscriptions', { thread: shared.id }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ watching: Ends, watchers: Ends }))),
            Effect.map(({ watching, watchers }) => ({ watching: watching.map(({ title }) => title), watchers: watchers.map(({ title }) => title).toSorted() })),
          )
        // Neither its title nor its id: a row of a private thread is not there at all.
        for (const who of [dave, bob]) assert.deepStrictEqual(yield* listed(who), { watching: [], watchers: ['Other'] })
        assert.deepStrictEqual(yield* listed(guest), { watching: [], watchers: [] })
        assert.deepStrictEqual(yield* listed(alice), { watching: ['Hidden'], watchers: ['Other', 'Secret'] })
      }),
      withReach,
    ),
  )

  it.live('a line of the landing queue is its thread’s, and the order of the queue an admin’s', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-words-queue-' })
      const queue = path.join(folder, 'land-queue.txt')
      const ledger = path.join(folder, 'ledger.tsv')
      yield* fs.writeFileString(queue, '')
      yield* fs.writeFileString(path.join(folder, 'landq.conf'), `fleet=${folder}\nstate=${folder}\nrepo=${folder}\nhost here,config=/c,cmd=true\n`)
      yield* fs.writeFileString(ledger, '')
      yield* boot(
        Effect.gen(function* () {
          const made = yield* scene
          const { secret, shared } = made
          const lines = [`l-secret\tqueued\tby=thread-${secret.id}`, `l-shared\tqueued\tby=thread-${shared.id}`, 'l-lead\tqueued\tby=lead']
          yield* fs.writeFileString(ledger, `${lines.map((line, at) => `${at + 1}\t2026-12-08 21:4${at}:00\t${line}`).join('\n')}\n`)
          const on = (bookmark: string): ReadonlyArray<Call> => [
            ['landing.requeue', { bookmark }],
            ['landing.drop', { bookmark, reason: 'not needed' }],
          ]
          const reorder: Call = ['landing.reorder', { bookmark: 'l-shared' }]
          const leftovers = ['abandon', 'land', 'remove', 'rescue'].map((verb): Call => [`leftovers.${verb}`, { ids: ['workspace:none'], confirm: true }])
          for (const [name, who] of strangers)
            yield* refused(made, who, [...on('l-secret'), ...on('l-lead'), ...on('l-none'), reorder, ...leftovers], true, name)
          for (const [name, who] of readers) yield* refused(made, who, on('l-shared'), true, name)
          yield* refused(made, alice, on('l-secret'), false, 'creator')
          yield* refused(made, dave, on('l-shared'), false, 'member')
          yield* refused(made, root, [reorder, ...on('l-lead'), ...leftovers], false, 'owner')
        }),
        { ...withReach, settings: { ...withReach.settings, 'integration-queue': { fleet: { queue, ledger } } } },
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
