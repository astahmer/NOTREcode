import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { callersBesides, human } from '@notrecode/kernel-test/invocation'
import type { ScriptedStep } from '@notrecode/models'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { reviewsAccept, reviewsGet, reviewsList, reviewsReject } from '@notrecode/reviews/contracts'
import { runsGet } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { Deferred, Effect, Fiber, FileSystem, Path, type Scope, Stream } from 'effect'
import { integrationsList } from '@notrecode/integration-queue/contracts'
import {
  backlogClaim,
  backlogCreate,
  backlogComment,
  backlogDone,
  backlogGet,
  backlogList,
  backlogMove,
  backlogReconcile,
  backlogRelease,
  backlogRemove,
  backlogRestore,
  backlogStart,
  backlogUpdate,
  backlogWatch,
} from '../src/contracts.ts'
import { ItemRefs } from '../src/refs.ts'
import { as, assertOnMain, initRepo, mainDescription, scratch, session, untilDetail, untilItem, scriptedRoute } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)))

const alice: Participant = { id: 'agent:alice', kind: 'agent' }
const bob: Participant = { id: 'agent:bob', kind: 'agent' }

/** One scripted turn that writes a file, so the run has a real diff and its review gate opens. */
const reviewedTurn = (file: string): ReadonlyArray<ScriptedStep> => [
  { toolCalls: [{ name: 'fs_write', params: { path: file, content: 'changed\n' } }] },
  { text: ['done'] },
]

describe('b: references', () => {
  it('parses item ids and rejects look-alikes', () => {
    assert.deepStrictEqual(ItemRefs.inText('see b:k3f9, b:K3F9 and (b:a2b4c).'), ['k3f9', 'a2b4c'])
    assert.deepStrictEqual(
      ItemRefs.inText('rb:k3f9 /b:k3f9 b:k3f9xy b:1234 b:todo b:k3f'),
      [],
      'prefixes, suffixes, all-digit and non-Crockford words are not refs',
    )
    assert.strictEqual(ItemRefs.parse('b:k3f9'), 'k3f9')
    assert.strictEqual(ItemRefs.parse('9999'), undefined)
  })

  it('mints ids with a letter that no item holds', () => {
    // `0000` has no letter and `a000` is taken: the third draw wins.
    const draws = [0, 0, 0, 0, 10, 0, 0, 0, 11, 0, 0, 0]
    let index = 0
    const id = ItemRefs.mint({ taken: new Set(['a000']), pick: bound => (draws[index++] ?? 1) % bound })
    assert.strictEqual(id, 'b000')
  })
})

describe('items', () => {
  live('create, update, move and the done governance; removal needs confirm', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const blocker = yield* kernel.invoke(backlogCreate, { title: 'Blocker', status: 'todo' })
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship it', body: `needs b:${blocker.id}`, priority: 'high', tags: ['web'] })
          assert.strictEqual(item.status, 'inbox')
          assert.deepStrictEqual(
            item.links.map(link => [link.type, link.target, link.relation]),
            [['item', blocker.id, 'related']],
            'a b: ref in the body links the item',
          )
          const dependent = yield* kernel.invoke(backlogUpdate, {
            id: `b:${item.id}`,
            addLinks: [{ type: 'item', target: blocker.id, relation: 'depends-on' }],
            removeLinks: [{ type: 'item', target: blocker.id }],
            expectedRevision: item.revision,
          })
          assert.deepStrictEqual(
            dependent.links.map(link => link.relation),
            ['depends-on'],
          )
          const stale = yield* Effect.flip(kernel.invoke(backlogUpdate, { id: item.id, title: 'x', expectedRevision: item.revision }))
          assert.strictEqual(stale._tag, 'RevisionConflict')

          const ready = (yield* kernel.invoke(backlogList, { ready: true })).items.map(each => each.id)
          assert.include(ready, blocker.id)
          assert.notInclude(ready, item.id, 'an item whose depends-on is open is not ready')

          const refused = yield* Effect.flip(kernel.invoke(backlogMove, { id: blocker.id, status: 'done' }).pipe(as(alice)))
          assert.strictEqual(refused._tag, 'TransitionRefused', 'an agent cannot mark work done without an accepted review')
          yield* kernel.invoke(backlogMove, { id: blocker.id, status: 'done' })
          assert.include(
            (yield* kernel.invoke(backlogList, { ready: true })).items.map(each => each.id),
            item.id,
          )

          // Owner 2026-12-19: a thread's header chip read `backlog.list {limit: 1000}` (824 kB) to find the item linking it.
          const attempted = yield* kernel.invoke(backlogGet, { id: blocker.id })
          yield* kernel.invoke(backlogUpdate, {
            id: blocker.id,
            addLinks: [{ type: 'thread', target: 't1', relation: 'attempt' }],
            expectedRevision: attempted.item.revision,
          })
          assert.deepStrictEqual(
            (yield* kernel.invoke(backlogList, { thread: 't1' })).items.map(each => each.id),
            [blocker.id],
            'a thread names only the items that link it',
          )

          const image = 'artifact:sha256:' + 'a'.repeat(64)
          yield* Effect.flip(kernel.invoke(backlogComment, { id: item.id, body: '  ' }))
          yield* kernel.invoke(backlogComment, { id: item.id, body: '', image })
          yield* kernel.invoke(backlogComment, { id: item.id, body: 'Caption', image })
          const replies = (yield* kernel.invoke(backlogGet, { id: item.id })).comments
          assert.deepEqual(
            replies.map(row => [row.body, row.image]),
            [
              ['', image],
              ['Caption', image],
            ],
          )
          const badColumn = yield* Effect.flip(kernel.invoke(backlogMove, { id: item.id, status: 'nowhere' }))
          assert.strictEqual(badColumn._tag, 'ItemInvalid')
          const unconfirmed = yield* Effect.flip(kernel.invokeEncoded(backlogRemove.id, { ids: [item.id], confirm: false }))
          assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'removing needs the explicit confirm: true opt-in')
          const ids = [item.id, 'missing', 'b:' + item.id] as const
          const preview = yield* kernel.invoke(backlogRemove, { ids })
          assert.deepEqual(
            preview.results.map(row => row.status),
            ['preview', 'failed'],
          )
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.id, item.id)
          const removed = yield* kernel.invoke(backlogRemove, { ids, confirm: true })
          assert.deepEqual(
            removed.results.map(row => row.status),
            ['removed', 'failed'],
          )
          const gone = yield* Effect.flip(kernel.invoke(backlogGet, { id: item.id }))
          assert.strictEqual(gone._tag, 'ItemNotFound')

          const tools = (yield* kernel.invoke(toolsList, {})).tools.map(tool => tool.operation)
          assert.includeMembers(tools, ['backlog.list', 'backlog.start', 'backlog.claim', 'backlog.sync', 'backlog.remove'])
          assert.notInclude(tools, 'backlog.tracker.fetch', 'the tracker seam stays internal')
        }),
      )
    }),
  )
})

describe('claims', () => {
  live('two agents never hold the same item; only the holder or a person releases; a claimed item cannot be started by another agent', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Contended', status: 'todo' })
          const claimed = yield* kernel.invoke(backlogClaim, { id: item.id }).pipe(as(alice))
          assert.strictEqual(claimed.claim?.holder.id, alice.id)

          const conflict = yield* Effect.flip(kernel.invoke(backlogClaim, { id: item.id }).pipe(as(bob)))
          assert.strictEqual(conflict._tag, 'ClaimConflict')
          if (conflict._tag === 'ClaimConflict') assert.include(conflict.hint, 'do not retry')

          const renewed = yield* kernel.invoke(backlogClaim, { id: item.id, leaseMinutes: 5 }).pipe(as(alice))
          assert.isAbove(renewed.revision, claimed.revision, 'the holder renews its own lease')

          const threadsBefore = (yield* kernel.invoke(threadsList, {})).threads.length
          const startConflict = yield* Effect.flip(kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id }).pipe(as(bob)))
          assert.strictEqual(startConflict._tag, 'ClaimConflict')
          assert.lengthOf((yield* kernel.invoke(threadsList, {})).threads, threadsBefore, 'a refused start creates no thread')

          const notHolder = yield* Effect.flip(kernel.invoke(backlogRelease, { id: item.id }).pipe(as(bob)))
          assert.strictEqual(notHolder._tag, 'ClaimConflict')
          const released = yield* kernel.invoke(backlogRelease, { id: item.id })
          assert.isNull(released.claim, 'a person can release anyone’s claim')
          assert.strictEqual((yield* kernel.invoke(backlogClaim, { id: item.id }).pipe(as(bob))).claim?.holder.id, bob.id)
        }),
      )
    }),
  )

  live('whoever started an item may give its claim up again; nobody else but a person, and renewing a claim is not taking it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // A client over MCP is asked before each change otherwise; this test is about who may release.
      yield* fs.makeDirectory(dirs.home, { recursive: true })
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const starter: Participant = { id: 'mcp:starter', kind: 'mcp', onBehalfOf: { id: 'local', kind: 'human' } }
          const started = yield* kernel.invoke(backlogCreate, { title: 'Started for another', status: 'todo' })
          yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: started.id }).pipe(as(starter))
          const held = (yield* kernel.invoke(backlogGet, { id: started.id })).item.claim
          assert.notStrictEqual(held?.holder.id, starter.id, 'the agent that works on it holds it')
          const outcomes = yield* Effect.forEach(callersBesides('local'), caller =>
            kernel.invoke(backlogRelease, { id: started.id }).pipe(
              as(caller),
              Effect.match({
                onSuccess: () => ({ caller: caller.id, outcome: 'released', hint: '' }),
                onFailure: error => ({ caller: caller.id, outcome: error._tag, hint: error._tag === 'ClaimConflict' ? error.hint : '' }),
              }),
            ),
          )
          assert.deepStrictEqual(
            outcomes.map(({ caller, outcome }) => [caller, outcome]),
            callersBesides('local').map(({ id }) => [id, 'ClaimConflict']),
            'neither the holder, nor who took it, nor a person: refused',
          )
          const still = (yield* kernel.invoke(backlogGet, { id: started.id })).item.claim
          assert.strictEqual(still?.holder.id, held?.holder.id, 'the claim stands')
          for (const { caller, hint } of outcomes) assert.include(hint, 'ask the person with a question', caller)
          assert.isNull((yield* kernel.invoke(backlogRelease, { id: started.id }).pipe(as(starter))).claim)

          const other = yield* kernel.invoke(backlogCreate, { title: 'Held by alice', status: 'todo' })
          yield* kernel.invoke(backlogClaim, { id: other.id }).pipe(as(alice))
          yield* kernel.invoke(backlogClaim, { id: other.id, holder: { id: alice.id, kind: 'agent' } }).pipe(as(starter))
          const refused = yield* Effect.flip(kernel.invoke(backlogRelease, { id: other.id }).pipe(as(starter)))
          assert.strictEqual(refused._tag, 'ClaimConflict', 'a renewal for the holder does not make the claim yours')
          assert.isNull((yield* kernel.invoke(backlogRelease, { id: other.id }).pipe(as(alice))).claim)
        }),
      )
    }),
  )

  live('of two concurrent claims exactly one wins', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Race', status: 'todo' })
          const outcomes = yield* Effect.all(
            [alice, bob].map(agent => Effect.result(kernel.invoke(backlogClaim, { id: item.id }).pipe(as(agent)))),
            { concurrency: 'unbounded' },
          )
          assert.deepStrictEqual(outcomes.map(outcome => outcome._tag).toSorted(), ['Failure', 'Success'])
        }),
      )
    }),
  )
})

describe('lifecycle', () => {
  live('start → review → accept → done, with links, a receipt and the claim released', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: reviewedTurn('login.ts') },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Fix login', body: 'The form drops the password.', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          assert.strictEqual(started.reviewMode, 'human')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'waiting', 'the run is held in review, not completed')

          const inReview = yield* untilItem(item.id, each => each.status === 'review')
          assert.strictEqual(inReview.attention, 'review')
          assert.strictEqual(inReview.claim?.holder.id, 'scripted/default', 'the agent holds the item while it is in review')
          assert.includeMembers(
            inReview.links.map(link => `${link.type}:${link.relation}`),
            ['thread:attempt', 'run:attempt', 'review:attempt'],
          )

          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewId: review.id })

          const done = yield* untilItem(item.id, each => each.status === 'done')
          assert.isNull(done.claim)
          assert.strictEqual(done.attention, 'none')
          const detail = yield* untilDetail(item.id, each => each.receipts.length > 0)
          assert.lengthOf(detail.receipts, 1, 'one receipt for the attempt')
          assert.strictEqual(detail.receipts[0]?.runId, started.runId)
          assert.includeMembers(
            detail.activity.map(entry => entry.kind),
            ['created', 'claimed', 'linked', 'moved', 'review'],
          )
          const [first] = (yield* kernel.invoke(messagesList, { thread: started.threadId })).messages
          const prompt = first?.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('') ?? ''
          assert.include(prompt, `b:${item.id}: Fix login`, 'the item is the prompt')
          assert.include(prompt, 'The form drops the password.')
        }),
      )
    }),
  )

  live('the first review state of an item links the run, even when the review opens before start hears back', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: reviewedTurn('notes.txt') },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Look at notes', status: 'todo' })
          const subscribed = yield* Deferred.make<void>()
          const firstReview = yield* kernel.stream(backlogWatch, {}).pipe(
            Stream.tap(change => (change._tag === 'Subscribed' ? Deferred.succeed(subscribed, undefined) : Effect.void)),
            Stream.filter(change => change._tag !== 'Subscribed' && change.id === item.id),
            Stream.mapEffect(() => Effect.map(kernel.invoke(backlogGet, { id: item.id }), detail => detail.item)),
            Stream.filter(each => each.status === 'review'),
            Stream.runHead,
            Effect.flatMap(Effect.fromOption),
            Effect.forkChild,
          )
          yield* Deferred.await(subscribed)
          // `wait: true` answers once the run parks, so the review opens before `start` hears back from `agent.run`.
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const inReview = yield* Fiber.join(firstReview)
          assert.isTrue(
            inReview.links.some(link => link.type === 'run' && link.relation === 'attempt' && link.target === started.runId),
            `the first review state links the run (${JSON.stringify(inReview.links.map(link => `${link.type}:${link.target}`))})`,
          )
        }),
      )
    }),
  )

  live('a rejected review puts the item back in todo, flagged and unclaimed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: reviewedTurn('risky.txt') },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Risky', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsReject, { reviewId: review.id, reason: 'wrong approach' })
          const back = yield* untilItem(item.id, each => each.status === 'todo')
          assert.strictEqual(back.attention, 'blocked')
          assert.include(back.attentionNote ?? '', 'wrong approach')
          assert.isNull(back.claim)
        }),
      )
    }),
  )

  live('a run that completes with zero changed files puts the item in review, released and flagged, never done', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['nothing to change'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'No-op', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'completed')
          // The run's end reaches the backlog through an observer, which may still be at work when the start returns.
          const after = yield* untilItem(item.id, each => each.status === 'review')
          assert.strictEqual(after.attention, 'review')
          assert.isNull(after.claim, 'no review decision exists to release the claim later')
          assert.include(after.attentionNote ?? '', 'completed without a review')
          assert.isFalse(
            after.links.some(link => link.type === 'review'),
            'no review gate opened',
          )
          assert.lengthOf((yield* kernel.invoke(backlogReconcile, {})).runs, 0, 'the item was settled when the run ended')
        }),
      )
    }),
  )

  live('a question in an old attempt thread leaves the item to the attempt working it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const gate = path.join(dirs.root, 'second-attempt-goes-on')
      const working = yield* Deferred.make<void>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [
            { text: ['nothing to change'] },
            // The second attempt's turn waits on this file, so it is still working when the question arrives.
            () => {
              Deferred.doneUnsafe(working, Effect.void)
              return {
                toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e "${gate}" ] && [ -d "${path.dirname(gate)}" ]; do sleep 0.05; done` } }],
              }
            },
            { text: ['still working'] },
            { text: ['just a question'] },
            { text: ['answered'] },
            { text: ['done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Twice', status: 'todo' })
          const first = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          // A person sends it back, then starts it again without waiting: the second attempt holds the item and works.
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'todo' })
          const second = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: false })
          const held = yield* untilItem(item.id, each => each.status === 'doing' && each.claim !== null)
          assert.notStrictEqual(first.threadId, second.threadId, 'two attempts, two threads')
          const attemptOf = (each: typeof held) => each.links.findLast(link => link.type === 'run' && link.relation === 'attempt')?.target
          const runBefore = attemptOf(held)
          // Scripted turns go to whoever asks first: the question waits until the second attempt took this one.
          yield* Deferred.await(working)
          // Someone asks a question in the first attempt's thread: its run changes nothing, and that is not this item's attempt.
          yield* kernel.invoke(messagesSend, { thread: first.threadId, parts: [{ _tag: 'Text', text: 'what did you find?' }] })
          yield* kernel.invoke(agentRun, { threadId: first.threadId, wait: true })
          const after = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(after.status, 'doing', 'the attempt working it keeps its column')
          assert.deepStrictEqual(after.claim, held.claim, "the second attempt's claim stays its own")
          assert.strictEqual(attemptOf(after), runBefore, "an old thread's run is not the attempt")
          // Release the blocked turn so nothing outlives the test.
          yield* fs.writeFileString(gate, 'go\n')
        }),
      )
    }),
  )

  live('a question in the thread of a rejected attempt leaves the item in todo', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [...reviewedTurn('risky.txt'), { text: ['nothing to change'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Rejected', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsReject, { reviewId: review.id, reason: 'wrong approach' })
          const rejected = yield* untilItem(item.id, each => each.status === 'todo')
          const runBefore = rejected.links.findLast(link => link.type === 'run' && link.relation === 'attempt')?.target
          yield* kernel.invoke(messagesSend, { thread: started.threadId, parts: [{ _tag: 'Text', text: 'why that approach?' }] })
          yield* kernel.invoke(agentRun, { threadId: started.threadId, wait: true })
          const after = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(after.status, 'todo', 'a rejected item stays where the decision left it')
          assert.strictEqual(after.attention, 'blocked')
          assert.isNull(after.claim)
          assert.strictEqual(
            after.links.findLast(link => link.type === 'run' && link.relation === 'attempt')?.target,
            runBefore,
            "the question's run is not the attempt",
          )
        }),
      )
    }),
  )

  live('with reviewMode off the run completes; the item is put in review flagged and unclaimed, never done', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['done'] }], backlog: { reviewMode: 'off' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ungated', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'completed')
          const after = yield* untilItem(item.id, each => each.status !== 'doing')
          assert.strictEqual(after.status, 'review')
          assert.strictEqual(after.attention, 'review')
          assert.isNull(after.claim)
          assert.lengthOf((yield* kernel.invoke(backlogReconcile, {})).runs, 0, 'reconcile is idempotent')
        }),
      )
    }),
  )

  // 2026-12-25: the receipt was written before the move, so an item stayed in doing for as long as the usage report took.
  live('an item reaches review while its usage report is still being read, and its receipt follows', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const answered = yield* Deferred.make<void>()
      const slowReport = definePlugin({
        id: 'slow-usage-report',
        version: '1.0.0',
        setup: Effect.succeed([contribute(usageReport).around({ name: 'held', wrap: next => input => Effect.andThen(Deferred.await(answered), next(input)) })]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['done'] }], backlog: { reviewMode: 'off' }, plugins: [slowReport] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Slow report', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const moved = yield* untilDetail(item.id, each => each.item.status === 'review')
          assert.lengthOf(moved.receipts, 0, 'the report has not answered yet')
          yield* Deferred.succeed(answered, undefined)
          const told = yield* untilDetail(item.id, each => each.receipts.length > 0)
          assert.strictEqual(told.receipts[0]?.runId, started.runId)
          assert.isAbove(told.spent.calls, 0)
        }),
      )
    }),
  )

  // Dogfooding F21: a timer woke a done item's thread; the new run's review moved the item back to review.
  live("a later run on a done item's thread opens a review but leaves the item done", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [...reviewedTurn('first.txt'), ...reviewedTurn('checked.txt')] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Finished', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [first] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (first === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewId: first.id })
          yield* untilItem(item.id, each => each.status === 'done')

          yield* kernel.invoke(messagesSend, { thread: started.threadId, parts: [{ _tag: 'Text', text: 'Wake: check it again.' }] })
          yield* kernel.invoke(agentRun, { threadId: started.threadId, wait: true })
          const linked = yield* untilItem(item.id, each => each.links.filter(link => link.type === 'review').length === 2)
          assert.strictEqual(linked.status, 'done')
          const last = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.findLast(entry => entry.kind === 'review')
          assert.include(last?.text ?? '', 'it stays done (reopen it with backlog.move to rework it)')
        }),
      )
    }),
  )

  // Seen 2026-12-24: an item with two runs in one thread showed 209 calls where the thread had made 134.
  live('two runs in one thread count once in what the item spent', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [...reviewedTurn('first.txt'), ...reviewedTurn('second.txt')] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Two attempts', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewId: review.id })
          const done = yield* untilItem(item.id, each => each.status === 'done')
          // The accept's own receipt, before the second run adds to what the thread spent.
          yield* untilDetail(item.id, each => each.receipts.some(receipt => receipt.at >= done.updatedAt))
          yield* kernel.invoke(messagesSend, { thread: started.threadId, parts: [{ _tag: 'Text', text: 'Once more.' }] })
          yield* kernel.invoke(agentRun, { threadId: started.threadId, wait: true })
          const { receipts, spent } = yield* untilDetail(item.id, each => each.receipts.length === 2)
          const [first, second] = receipts
          if (first === undefined || second === undefined) return yield* Effect.die(`expected two receipts, found ${receipts.length}`)
          assert.strictEqual(first.threadId, second.threadId)
          assert.isAbove(first.calls, 0)
          assert.isAbove(second.calls, first.calls, 'the second receipt holds the whole thread, the first run included')
          assert.deepStrictEqual(spent, { calls: second.calls, tokens: second.inputTokens + second.outputTokens, costMicros: second.costMicros })
        }),
      )
    }),
  )

  // Dogfooding F8: `notre backlog start` answered a run id its process never recorded; reconcile left the item in doing.
  live('reconcile puts an attempt whose run was never recorded back in todo, flagged and unclaimed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Stranded', status: 'doing' })
          yield* kernel.invoke(backlogUpdate, { id: item.id, addLinks: [{ type: 'run', target: 'lost-run', relation: 'attempt' }] })
          const report = yield* kernel.invoke(backlogReconcile, {})
          assert.deepStrictEqual(report.runs, [{ id: item.id, reason: 'run lost-run was never recorded (the process that started it ended first)' }])
          const after = (yield* kernel.invoke(backlogGet, { id: item.id })).item
          assert.strictEqual(after.status, 'todo')
          assert.strictEqual(after.attention, 'blocked')
          assert.include(after.attentionNote ?? '', 'retry with backlog.start')
          assert.isNull(after.claim)
        }),
      )
    }),
  )

  live('b:<id> in a thread message links the thread and moves a todo item to doing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Referenced', status: 'todo' })
          const thread = yield* kernel.invoke(threadsCreate, { title: 'chat' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `picking up b:${item.id} and b:zzzz` }] })
          const moved = yield* untilItem(item.id, each => each.status === 'doing')
          assert.deepStrictEqual(
            moved.links.map(link => [link.type, link.target, link.relation]),
            [['thread', thread.id, 'discussed-in']],
          )
        }),
      )
    }),
  )
})

/**
 * One scripted turn that writes a file with each tool family (fs.write, fs.applyPatch, shell.run whose cwd is the
 * workspace root) and records the system prompt it was given, so a test can check which AGENTS.md the turn read.
 */
const writeEverywhere = (systems: Array<string>): ReadonlyArray<ScriptedStep> => [
  request => {
    systems.push(request.system ?? '')
    return {
      toolCalls: [
        { name: 'fs_write', params: { path: 'written.txt', content: 'by fs.write\n' } },
        { name: 'fs_applyPatch', params: { patch: '*** Begin Patch\n*** Add File: patched.txt\n+by fs.applyPatch\n*** End Patch' } },
        { name: 'shell_run', params: { command: 'echo by shell.run > shelled.txt' } },
      ],
    }
  },
  { text: ['wrote three files'] },
]
const outputs = ['written.txt', 'patched.txt', 'shelled.txt']

/** Every tool output is in `workspace`, none in `project`, and the turn read the workspace's AGENTS.md. */
const assertInWorkspace = (input: { readonly workspace: string; readonly project: string; readonly systems: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const file of outputs) {
      assert.isTrue(yield* fs.exists(path.join(input.workspace, file)), `${file} is in the workspace`)
      assert.isFalse(yield* fs.exists(path.join(input.project, file)), `${file} is not in the project root`)
    }
    assert.include(input.systems[0] ?? '', `Instructions from ${path.join(input.workspace, 'AGENTS.md')}`, 'the prompt reads the workspace AGENTS.md')
  }).pipe(Effect.provide(NodeServices.layer))

const jjLive = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  // Real `jj` processes (init, workspace add) and a full agent turn: a few seconds, not the 2 s unit default.
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000)

describe('attempt workspace', () => {
  jjLive('backlog.start runs every tool call and the prompt of the attempt in its JJ workspace, not the project root', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const systems: Array<string> = []
      yield* session(
        { home: dirs.home, workspace: project, turns: writeEverywhere(systems), workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Write files', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, project, wait: true })
          const workspace = started.workspace
          if (workspace === null) return yield* Effect.die('backlog.start created no workspace')
          assert.notStrictEqual(workspace, project)
          yield* assertInWorkspace({ workspace, project, systems })
        }),
      )
    }),
  )

  jjLive('without `project` the attempt takes the caller’s project, so the web and CLI start get a workspace too', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const systems: Array<string> = []
      yield* session(
        { home: dirs.home, workspace: project, turns: writeEverywhere(systems), workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'From the board', status: 'todo' })
          const started = yield* kernel
            .invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
            .pipe(withInvocation(human('local', { scope: { project }, correlationId: 'board' })))
          const workspace = started.workspace
          if (workspace === null) return yield* Effect.die('backlog.start created no workspace from the caller’s project')
          yield* assertInWorkspace({ workspace, project, systems })
          const linked = (yield* kernel.invoke(backlogGet, { id: item.id })).item.links.filter(link => link.type === 'workspace')
          assert.deepStrictEqual(
            linked.map(link => link.target),
            [workspace],
          )
        }),
      )
    }),
  )

  jjLive('a caller’s project that is not a JJ repository runs the attempt in place and says why; a named one fails the start', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [{ text: ['done'] }], workspaces: {} },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Plain folder', status: 'todo' })
          const started = yield* kernel
            .invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
            .pipe(withInvocation(human('local', { scope: { project: dirs.workspace }, correlationId: 'board' })))
          assert.isNull(started.workspace)
          const linked = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.find(entry => entry.kind === 'linked')
          assert.include(linked?.text ?? '', 'no JJ workspace')

          const named = yield* kernel.invoke(backlogCreate, { title: 'Named folder', status: 'todo' })
          const failed = yield* Effect.flip(kernel.invoke(backlogStart, { route: scriptedRoute, id: named.id, project: dirs.workspace, wait: true }))
          assert.strictEqual(failed._tag, 'BacklogFailure')
        }),
      )
    }),
  )

  jjLive('with autoWorkspace on, backlog.start links the workspace threads.create provisioned instead of failing', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const threads = path.join(dirs.root, 'threads')
      const systems: Array<string> = []
      yield* session(
        {
          home: dirs.home,
          workspace: project,
          turns: writeEverywhere(systems),
          workspaces: { workspacesDirectory: threads, autoWorkspace: { projectRoot: project } },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Auto', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, project, wait: true })
          assert.strictEqual(started.workspace, path.join(threads, `thread-${started.threadId}`))
          yield* assertInWorkspace({ workspace: started.workspace ?? '', project, systems })
        }),
      )
    }),
  )

  jjLive('an auto-workspace thread runs every tool call and the prompt of its turn in its JJ workspace', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const threads = path.join(dirs.root, 'threads')
      const systems: Array<string> = []
      yield* session(
        {
          home: dirs.home,
          workspace: project,
          turns: writeEverywhere(systems),
          backlog: { reviewMode: 'off' },
          workspaces: { workspacesDirectory: threads, autoWorkspace: { projectRoot: project } },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'plain' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'write the files' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          yield* assertInWorkspace({ workspace: path.join(threads, `thread-${thread.id}`), project, systems })
        }),
      )
    }),
  )
})

describe('done governance', () => {
  live('an attributed done names the real actor, the person it was done for and why; a non-person is still refused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const person: Participant = { id: 'dana', kind: 'human' }
          const item = yield* kernel.invoke(backlogCreate, { title: 'Verified by an agent', status: 'todo' })
          // The agent ran the verification; the item is done for the person accountable for it.
          const moved = yield* kernel
            .invoke(backlogDone, { id: item.id, status: 'done', onBehalfOf: person, reason: `verified task b:${item.id}` })
            .pipe(as(alice))
          assert.strictEqual(moved.status, 'done')
          assert.isNull(moved.claim, 'a done closes the item like any other done move')
          const activity = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.findLast(entry => entry.kind === 'moved')
          assert.deepInclude(
            activity,
            { actor: alice, onBehalfOf: person, reason: `verified task b:${item.id}` },
            'the entry keeps the actor, the person it was done for, and the reason',
          )
          assert.include(activity?.text ?? '', 'on behalf of dana', 'and reads that way on a board')

          const other = yield* kernel.invoke(backlogCreate, { title: 'Not for an agent', status: 'todo' })
          const attributedToAgent = yield* Effect.flip(
            kernel.invoke(backlogDone, { id: other.id, status: 'done', onBehalfOf: { id: 'agent:bob', kind: 'agent' }, reason: 'because' }).pipe(as(alice)),
          )
          assert.deepInclude(attributedToAgent, { _tag: 'TransitionRefused' }, 'an agent cannot stand in for itself')
          const plain = yield* Effect.flip(kernel.invoke(backlogMove, { id: other.id, status: 'done' }).pipe(as(alice)))
          assert.deepInclude(plain, { _tag: 'TransitionRefused' }, 'and an agent moving to done directly is still refused')
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: other.id })).item.status, 'todo', 'nothing moved')
        }),
      )
    }),
  )
  live('nobody marks an item done for a person, by a move or in their name; the person does', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // Full access answers the approval question of a changing call, so what refuses here is the done rule itself.
      yield* fs.makeDirectory(dirs.home, { recursive: true })
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Mine to close', status: 'todo' })
          for (const participant of callersBesides('local')) {
            const { id, kind } = participant
            const moved = yield* Effect.flip(kernel.invoke(backlogMove, { id: item.id, status: 'done' }).pipe(as(participant)))
            const named = yield* Effect.flip(
              kernel.invoke(backlogDone, { id: item.id, status: 'done', onBehalfOf: { id, kind }, reason: 'because' }).pipe(as(alice)),
            )
            assert.deepStrictEqual([moved._tag, named._tag], ['TransitionRefused', 'TransitionRefused'], id)
          }
          assert.strictEqual((yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })).status, 'done')
        }),
      )
    }),
  )
  live('moving an item to done while its review is pending refuses with a hint; acceptReview accepts it and the accept moves it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: reviewedTurn('pending.txt') },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Pending', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const inReview = yield* untilItem(item.id, each => each.status === 'review')
          const review = inReview.links.findLast(link => link.type === 'review')?.target ?? ''

          const refused = yield* Effect.flip(kernel.invoke(backlogMove, { id: item.id, status: 'done' }))
          assert.strictEqual(refused._tag, 'TransitionRefused', 'a person cannot skip a pending review either')
          if (refused._tag === 'TransitionRefused') {
            assert.include(refused.hint, 'acceptReview: true')
            assert.include(refused.hint, `reviews.accept ${review}`)
          }
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.status, 'review', 'the refusal moved nothing')

          const moved = yield* kernel.invoke(backlogMove, { id: item.id, status: 'done', acceptReview: true })
          assert.strictEqual(moved.status, 'done', 'the move returns the item the accept moved')
          assert.isNull(moved.claim)
          assert.strictEqual((yield* kernel.invoke(reviewsGet, { reviewId: review })).status, 'accepted')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'completed', 'the held run completes')
          const reviews = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.filter(entry => entry.kind === 'review').map(entry => entry.text)
          assert.deepStrictEqual(reviews, [`opened ${review}`, `accepted ${review}`], 'the observed accept is not applied a second time')
        }),
      )
    }),
  )

  live('restoring a done column while a review is pending refuses like the move, and moves nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: reviewedTurn('reopened.txt') },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Reopened', status: 'done' })
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'todo' })
          const reopened = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.findLast(entry =>
            entry.changes.some(change => change.field === 'status'),
          )
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          const inReview = yield* untilItem(item.id, each => each.status === 'review')
          const review = inReview.links.findLast(link => link.type === 'review')?.target ?? ''

          const refused = yield* Effect.flip(kernel.invoke(backlogRestore, { id: item.id, change: reopened?.id ?? '', field: 'status', apply: true }))
          assert.strictEqual(refused._tag, 'TransitionRefused', 'the earlier done column is no way around the pending review')
          if (refused._tag === 'TransitionRefused') assert.include(refused.hint, `reviews.accept ${review}`)
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.status, 'review', 'the refusal moved nothing')
          assert.strictEqual((yield* kernel.invoke(reviewsGet, { reviewId: review })).status, 'pending', 'and decided nothing')

          // Deciding the review is still the way to done, and it lets the held run complete before the session closes.
          assert.strictEqual((yield* kernel.invoke(backlogMove, { id: item.id, status: 'done', acceptReview: true })).status, 'done')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'completed')
        }),
      )
    }),
  )

  live('doneWhen integrated: an accept whose attempt cannot be integrated keeps the item in review, flagged', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('unlanded.txt'),
          backlog: { doneWhen: 'integrated' },
          workspaces: {},
          integrationQueue: {},
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // No project: the attempt has no JJ workspace, so there is nothing landing.enqueue can queue.
          const item = yield* kernel.invoke(backlogCreate, { title: 'Unlanded', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewId: review.id })
          const flagged = yield* untilItem(item.id, each => each.attention === 'blocked')
          assert.strictEqual(flagged.status, 'review')
          assert.include(flagged.attentionNote ?? '', 'not integrated')
          assert.include(flagged.attentionNote ?? '', 'WorkspaceNotFound')
          assert.include(flagged.attentionNote ?? '', `move b:${item.id} to done`)
          const done = yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })
          assert.strictEqual(done.status, 'done', 'a person still closes it by hand once the review is decided')
        }),
      )
    }),
  )

  jjLive('doneWhen integrated: accepting integrates the attempt workspace onto main, then the item is done', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      yield* session(
        {
          home: dirs.home,
          workspace: project,
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'landed.txt', content: 'landed\n' } }] }, { text: ['wrote it'] }],
          backlog: { doneWhen: 'integrated' },
          workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') },
          integrationQueue: {},
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Land it', status: 'todo' })
          const started = yield* kernel.invoke(backlogStart, { route: scriptedRoute, id: item.id, project, wait: true })
          yield* untilItem(item.id, each => each.status === 'review')
          const [review] = yield* kernel.invoke(reviewsList, { threadId: started.threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')
          yield* kernel.invoke(reviewsAccept, { reviewId: review.id })
          const done = yield* untilItem(item.id, each => each.status === 'done')
          assert.strictEqual(done.attention, 'none')
          const enqueued = yield* kernel.invoke(integrationsList, { thread: started.threadId })
          assert.lengthOf(enqueued, 1, 'the accept queued the landing through landing.enqueue')
          assert.strictEqual(enqueued[0]?.status, 'landed')
          const moved = (yield* kernel.invoke(backlogGet, { id: item.id })).activity.findLast(entry => entry.kind === 'moved')
          assert.include(moved?.text ?? '', 'and integrated')
          // The project working copy is not rebased by an integrate; main moved, so a new change on it has the file.
          assert.isFalse(yield* fs.exists(path.join(project, 'landed.txt')))
        }),
      )
      yield* assertOnMain(project, 'landed.txt')
      // Dogfooding F9: main moved to an attempt with `(no description set)`; it now names the item.
      assert.match(yield* mainDescription(project), /^b:\w+ Land it$/u)
    }),
  )
})
