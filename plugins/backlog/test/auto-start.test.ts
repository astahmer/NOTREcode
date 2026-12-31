import type { TrackerSource } from '@notrecode/outside-sync/sources'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Path, Redacted, Schema, type Scope } from 'effect'
import { backlogGet, backlogList, backlogSync } from '../src/contracts.ts'
import { fakeLinear } from './fake-linear.ts'
import { initRepo, scratch, session, untilItem } from './harness.ts'

/** About 0.6 s a started issue, waiting for the real `jj`. The first case also loads the plugins' code, once for the file (M1, 2026-12-31). */
const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000) // boots the local runtime, a real jj repo and agent turns

const linearSource: TrackerSource = { id: 'lin', kind: 'linear', team: 'ENG', token: 'secret:LINEAR', endpoint: 'https://linear.test/graphql' }

const CreatedTrigger = Schema.Struct({ id: Schema.String })
const decodeTrigger = Schema.decodeUnknownEffect(CreatedTrigger)
const Fired = Schema.Struct({ outcome: Schema.String })
const decodeFire = Schema.decodeUnknownEffect(Fired)

/** The resolved token, kept server-side: the fake only records that it reached the endpoint. */
const resolveSecret = (ref: string) => Effect.succeed(Redacted.make(`token-for-${ref}`))

const itemIdOf = (items: ReadonlyArray<{ readonly id: string; readonly external: { readonly key: string } | null }>, key: string) =>
  items.find(item => item.external?.key === key)?.id ?? ''

/** One scripted turn that writes a file, so the run has a real diff and its review gate opens. */
const reviewedTurn = (file: string) => [{ toolCalls: [{ name: 'fs_write', params: { path: file, content: 'changed\n' } }] }, { text: ['done'] }]

describe('tracker auto-start', () => {
  live('starts one issue carrying the label, defers the rest over maxActive, then starts the next on a later sync', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const linear = fakeLinear({
        issues: [
          { identifier: 'ENG-1', title: 'Labeled one', labels: ['notrecode'] },
          { identifier: 'ENG-2', title: 'Labeled two', labels: ['notrecode'] },
          { identifier: 'ENG-3', title: 'Unlabeled' },
        ],
      })
      const threads = path.join(dirs.root, 'threads')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // One reviewed change per started run: two syncs start two issues.
          turns: [...reviewedTurn('first.txt'), ...reviewedTurn('second.txt')],
          backlog: {
            sources: [{ ...linearSource, autoStart: { project, label: 'notrecode', model: 'scripted/default', maxActive: 1 } }],
            http: linear.layer,
            resolveSecret,
          },
          workspaces: { workspacesDirectory: threads },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          const items = (yield* kernel.invoke(backlogList, {})).items
          const labeled = ['ENG-1', 'ENG-2'].map(key => itemIdOf(items, key))
          const unlabeled = itemIdOf(items, 'ENG-3')

          assert.lengthOf(first?.started ?? [], 1, 'one slot is free')
          const started = first?.started[0]
          if (started === undefined) return yield* Effect.die('no run was started')
          assert.includeMembers(labeled, [started.id], 'a labeled issue gets the run')
          assert.isString(started.runId)

          const deferred = first?.deferred ?? []
          const other = labeled.find(id => id !== started.id) ?? ''
          assert.lengthOf(deferred, 1, 'the second labeled issue waits for a slot')
          assert.strictEqual(deferred[0]?.id, other)
          assert.include(deferred[0]?.reason ?? '', 'maxActive 1')
          assert.notInclude(
            [...(first?.started ?? []).map(entry => entry.id), ...deferred.map(entry => entry.id)],
            unlabeled,
            'an issue without the label is neither started nor deferred',
          )

          const inReview = yield* untilItem(started.id, each => each.status === 'review')
          assert.includeMembers(
            inReview.links.map(link => `${link.type}:${link.relation}`),
            ['thread:attempt', 'workspace:attempt', 'run:attempt'],
          )
          const workspaceLink = inReview.links.find(link => link.type === 'workspace')
          assert.isTrue((workspaceLink?.target ?? '').startsWith(threads), 'the attempt works in its own jj workspace')
          const runLink = inReview.links.find(link => link.type === 'run')
          assert.strictEqual(runLink?.target, started.runId)
          const detail = yield* kernel.invoke(backlogGet, { id: started.id })
          assert.includeMembers(
            detail.activity.map(entry => entry.kind),
            ['claimed'],
          )

          const [second] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            second?.started.map(entry => entry.id),
            [other],
            'the finished attempt is not restarted',
          )
          yield* untilItem(other, each => each.status === 'review')
        }),
      )
    }),
  )

  live('an auto-started run that changes nothing leaves doing and frees its slot for the next sync', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const linear = fakeLinear({
        issues: [
          { identifier: 'ENG-1', title: 'Labeled one', labels: ['notrecode'] },
          { identifier: 'ENG-2', title: 'Labeled two', labels: ['notrecode'] },
        ],
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: [{ text: ['nothing to change'] }, ...reviewedTurn('second.txt')],
          backlog: {
            sources: [{ ...linearSource, autoStart: { project, label: 'notrecode', model: 'scripted/default', maxActive: 1 } }],
            http: linear.layer,
            resolveSecret,
          },
          workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          const started = first?.started[0]
          if (started === undefined) return yield* Effect.die('no run was started')
          const settled = yield* untilItem(started.id, each => each.status === 'review').pipe(Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(settled), 'the zero-file run leaves doing without a review decision')
          if (Option.isSome(settled)) {
            assert.strictEqual(settled.value.attention, 'review')
            assert.isNull(settled.value.claim)
          }
          const waiting = (yield* kernel.invoke(backlogList, {})).items.filter(item => item.id !== started.id).map(item => item.id)
          const [second] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            second?.started.map(entry => entry.id),
            waiting,
            'the slot was freed: the other labeled issue started',
          )
          // A settled item keeps its attempt, so it never comes back as a candidate: no run starts it again in a loop.
          const [third] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(third?.started, [], 'the settled item is not auto-started again')
          const after = (yield* kernel.invoke(backlogGet, { id: started.id })).item
          assert.strictEqual(after.status, 'review', 'it waits for a person, not for another run')
          assert.lengthOf(
            after.links.filter(link => link.type === 'thread' && link.relation === 'attempt'),
            1,
            'one attempt, started once',
          )
        }),
      )
    }),
  )

  live('starts an issue only for a mention by an allowed author, and applies the budget', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const linear = fakeLinear({
        issues: [
          {
            identifier: 'ENG-4',
            title: 'Mentioned by Ana',
            comments: [{ id: 'c4', body: '@notrecode please pick this up', user: 'ana' }],
          },
          {
            identifier: 'ENG-5',
            title: 'Mentioned by a stranger',
            comments: [{ id: 'c5', body: '@notrecode please pick this up', user: 'mallory' }],
          },
        ],
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('mentioned.txt'),
          backlog: {
            sources: [
              {
                ...linearSource,
                autoStart: { project, mention: { text: '@notrecode', authors: ['ana'] }, model: 'scripted/default', maxActive: 1, budgetMicros: 5_000_000 },
              },
            ],
            http: linear.layer,
            resolveSecret,
          },
          workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          const items = (yield* kernel.invoke(backlogList, {})).items
          const mentioned = itemIdOf(items, 'ENG-4')
          const stranger = itemIdOf(items, 'ENG-5')

          assert.deepStrictEqual(
            first?.started.map(entry => entry.id),
            [mentioned],
            'the allowed author mention starts the issue',
          )
          assert.deepStrictEqual(first?.deferred, [], 'the stranger mention is never a candidate')
          const inReview = yield* untilItem(mentioned, each => each.status === 'review')
          assert.strictEqual(inReview.budgetMicros, 5_000_000, 'the run is capped by the item budget')
          assert.notInclude(
            [...(first?.started ?? []).map(entry => entry.id), ...(first?.deferred ?? []).map(entry => entry.id)],
            stranger,
            'the same mention by another author is ignored',
          )
        }),
      )
    }),
  )

  live('a trigger firing backlog.sync composes with auto-start (skipped when triggers is not loaded)', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-9', title: 'From a trigger', labels: ['notrecode'] }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: reviewedTurn('triggered.txt'),
          backlog: {
            sources: [{ ...linearSource, autoStart: { project, label: 'notrecode', model: 'scripted/default', maxActive: 1 } }],
            http: linear.layer,
            resolveSecret,
          },
          workspaces: { workspacesDirectory: path.join(dirs.root, 'threads') },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const loaded = yield* Effect.option(kernel.operation('triggers.create'))
          if (Option.isNone(loaded)) {
            yield* Effect.logWarning('the harness loads no triggers plugin: the trigger composition is skipped')
            return
          }
          const trigger = yield* decodeTrigger(
            yield* kernel.invokeEncoded('triggers.create', {
              name: 'labeled issue',
              source: { type: 'timer', config: { every: '1h' } },
              where: [{ path: 'data.action', equals: 'labeled' }],
              action: { _tag: 'Invoke', operation: 'backlog.sync', input: { source: 'lin' } },
            }),
          )
          const fire = yield* decodeFire(yield* kernel.invokeEncoded('triggers.runNow', { id: trigger.id, data: { action: 'labeled' } }))
          assert.strictEqual(fire.outcome, 'fired')
          const item = itemIdOf((yield* kernel.invoke(backlogList, {})).items, 'ENG-9')
          yield* untilItem(item, each => each.status === 'review')
        }),
      )
    }),
  )

  // Owner 2026-12-15: nothing runs on a default nobody picked.
  live('an autoStart that names no agent or model starts nothing, leaves the item ready and says why once in its activity', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const project = yield* initRepo(dirs.root)
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-1', title: 'Labeled one', labels: ['notrecode'] }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [{ ...linearSource, autoStart: { project, label: 'notrecode', maxActive: 1 } }], http: linear.layer, resolveSecret },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          yield* kernel.invoke(backlogSync, {})
          const id = itemIdOf((yield* kernel.invoke(backlogList, {})).items, 'ENG-1')
          assert.deepStrictEqual(first?.started, [], 'no run starts on a default')
          assert.include(first?.deferred[0]?.reason ?? '', 'names no agent or model')
          const detail = yield* kernel.invoke(backlogGet, { id })
          assert.isNull(detail.item.claim)
          assert.strictEqual(detail.item.attention, 'none', 'the item stays ready')
          assert.lengthOf(
            detail.activity.filter(entry => entry.text.includes('names no agent or model')),
            1,
            'a second sync does not say it again',
          )
        }),
      )
    }),
  )
})
