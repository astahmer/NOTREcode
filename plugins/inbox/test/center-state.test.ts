import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { NotificationKinds, notifyPublish, notifyResolve } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { inboxArchive, inboxGet, inboxMarkRead, inboxMarkSeen, inboxSnooze } from '../src/contracts.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, bob, claude, database, listInbox } from './harness.ts'

const kind = NotificationKinds.define({
  id: 'fixture.approval',
  title: 'A test notification',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.String,
})
const event = {
  schemaVersion: 1,
  eventId: 'one',
  producer: kind.producer,
  kind: kind.id,
  kindVersion: kind.version,
  severity: kind.severity,
  sourceRevision: 1,
  occurredAt: 1,
  audience: { _tag: 'Participant', participant: 'alice' },
  subject: { kind: 'fixture', id: 'ask' },
  title: 'Approve turn?',
  body: 'first detail',
  payload: 'safe',
  actions: [],
  groupKey: 'fixture',
  dedupeKey: 'ask',
} satisfies typeof notifyPublish.input.Type

/** A kind that says what the button to its Settings section reads. */
const worded = NotificationKinds.define({ ...kind.definition, id: 'fixture.worded', settingsLabel: 'Sign in…', look: { icon: 'key', label: 'Sign-in' } })

/** A signal, not an ask, whose kind says what it is about. */
const signal = NotificationKinds.define({ ...worded.definition, id: 'fixture.signal', severity: 'info' })
/** A signal whose kind declares no look. */
const plain = NotificationKinds.define({ ...kind.definition, id: 'fixture.plain', severity: 'info' })

const boot = () =>
  makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    makeInboxPlugin({
      notificationKinds: [
        { kind, owner: aliceRef },
        { kind: worded, owner: aliceRef },
        { kind: signal, owner: aliceRef },
        { kind: plain, owner: aliceRef },
      ],
    }),
  ])

describe('notification center state', () => {
  it.effect('enforces kind ownership, payload validation, and installation-scoped recipient state', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const publish = (input: typeof notifyPublish.input.Type) => kernel.invoke(notifyPublish, input).pipe(withInvocation(alice))
      assert.strictEqual((yield* kernel.invoke(notifyPublish, event).pipe(withInvocation(bob)))._tag, 'Failed')
      assert.strictEqual((yield* publish(event).pipe(Effect.provideService(CallerGrant, new Set([notifyPublish.id]))))._tag, 'Failed')
      assert.strictEqual((yield* publish({ ...event, payload: 17 }))._tag, 'Failed')
      assert.strictEqual((yield* publish({ ...event, audience: { _tag: 'Owner' } }))._tag, 'Failed')
      assert.strictEqual((yield* publish(event))._tag, 'Accepted')
      assert.strictEqual((yield* publish({ ...event, eventId: 'bob-one', audience: { _tag: 'Participant', participant: 'bob' } }))._tag, 'Accepted')
      const own = (yield* listInbox(kernel)).items[0]
      const other = (yield* listInbox(kernel, {}, bob)).items[0]
      assert.isDefined(own)
      assert.isDefined(other)
      if (own === undefined || other === undefined) return
      const remote = { ...alice, participant: { ...alice.participant, installation: 'another-installation' } }
      assert.deepEqual((yield* listInbox(kernel, {}, remote)).items, [])
      const denied = yield* kernel.invoke(inboxMarkRead, { ids: [own.id] }).pipe(withInvocation(remote), Effect.flip)
      assert.strictEqual(denied._tag, 'InboxItemNotFound')
      const deniedGet = yield* kernel.invoke(inboxGet, { id: other.id }).pipe(withInvocation(alice), Effect.flip)
      assert.strictEqual(deniedGet._tag, 'InboxItemNotFound')
      yield* kernel.invoke(inboxMarkSeen, { ids: [own.id] }).pipe(withInvocation(alice))
      const seen = yield* kernel.invoke(inboxGet, { id: own.id }).pipe(withInvocation(alice))
      assert.isNotNull(seen.seenAt)
      assert.strictEqual(seen.status, 'unread')
      yield* kernel.invoke(inboxMarkRead, { ids: [own.id] }).pipe(withInvocation(alice))
      assert.strictEqual((yield* listInbox(kernel, {}, bob)).items[0]?.status, 'unread')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a notice of no thread offers the Settings section its address names, in its kind’s words, and any other address offers nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const publish = (id: string, url: string, of = kind.id) =>
        kernel.invoke(notifyPublish, { ...event, kind: of, eventId: id, dedupeKey: id, title: id, url }).pipe(withInvocation(alice))
      yield* publish('settings', '/?settings=plugin:ai-accounts.accounts')
      yield* publish('worded', '/?settings=plugin:ai-accounts.accounts', worded.id)
      yield* publish('elsewhere', '/?panel=runs')
      yield* publish('misspelled', '/?settings=Not%20A%20Section')
      const answers = new Map((yield* listInbox(kernel)).items.map(item => [item.title, item.answers]))
      assert.deepStrictEqual(answers.get('settings'), [
        { label: 'Open Settings', command: 'page.settings.section', input: { section: 'plugin:ai-accounts.accounts' }, primary: true, quiet: false },
      ])
      assert.strictEqual(answers.get('worded')?.[0]?.label, 'Sign in…')
      assert.isTrue(answers.has('elsewhere') && answers.has('misspelled'))
      assert.isUndefined(answers.get('elsewhere'))
      assert.isUndefined(answers.get('misspelled'))
    }).pipe(Effect.provide(database)),
  )

  it.effect('a signal’s row carries its kind’s look and how pressing it is; an ask and a kind that declares none carry neither', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const publish = (id: string, of: typeof kind, urgency?: 'warning' | 'danger') =>
        kernel
          .invoke(notifyPublish, {
            ...event,
            kind: of.id,
            severity: of.severity,
            eventId: `${id}-${urgency}`,
            dedupeKey: id,
            title: id,
            ...(urgency === undefined ? {} : { urgency, sourceRevision: urgency === 'warning' ? 1 : 2 }),
          })
          .pipe(withInvocation(alice))
      const row = Effect.fn('listed row')(function* (id: string) {
        const found = (yield* listInbox(kernel)).items.find(item => item.title === id)

        return found === undefined ? undefined : { look: found.look, urgency: found.notification?.urgency }
      })
      yield* publish('signal', signal, 'warning')
      yield* publish('ask', worded)
      yield* publish('plain', plain)
      assert.deepStrictEqual(yield* row('signal'), { look: { icon: 'key', label: 'Sign-in' }, urgency: 'warning' })
      assert.deepStrictEqual(yield* row('ask'), { look: undefined, urgency: undefined })
      assert.deepStrictEqual(yield* row('plain'), { look: undefined, urgency: undefined })

      // More pressing than before is news: an archived row comes back, in its new colour.
      const id = (yield* listInbox(kernel)).items.find(item => item.title === 'signal')?.id
      assert.isDefined(id)
      if (id === undefined) return
      yield* kernel.invoke(inboxArchive, { ids: [id] }).pipe(withInvocation(alice))
      assert.isUndefined(yield* row('signal'))
      yield* publish('signal', signal, 'danger')
      assert.strictEqual((yield* row('signal'))?.urgency, 'danger')
    }).pipe(Effect.provide(database)),
  )

  it.effect('keeps archive on detail updates, reopens on material change, and never lifts a timed snooze early', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const publish = (patch: Partial<typeof notifyPublish.input.Type>) => kernel.invoke(notifyPublish, { ...event, ...patch }).pipe(withInvocation(alice))
      assert.strictEqual((yield* publish({}))._tag, 'Accepted')
      const row = (yield* listInbox(kernel)).items[0]
      assert.isDefined(row)
      if (row === undefined) return
      const own = { ids: [row.id] as const }
      const get = () => kernel.invoke(inboxGet, { id: row.id }).pipe(withInvocation(alice))
      yield* kernel.invoke(inboxArchive, own).pipe(withInvocation(alice))
      yield* kernel.invoke(inboxSnooze, { ...own, snooze: { _tag: 'UntilChange' } }).pipe(withInvocation(alice))
      yield* publish({ eventId: 'two', sourceRevision: 2, body: 'new detail' })
      assert.isNotNull((yield* get()).archivedAt)
      assert.deepEqual((yield* get()).snooze, { _tag: 'UntilChange' })
      yield* publish({ eventId: 'three', sourceRevision: 3, title: 'Material change' })
      assert.isNull((yield* get()).archivedAt)
      assert.isNull((yield* get()).snooze)
      yield* kernel.invoke(inboxSnooze, { ...own, snooze: { _tag: 'Until', at: 1_000 } }).pipe(withInvocation(alice))
      yield* publish({ eventId: 'four', sourceRevision: 4, title: 'Another change' })
      assert.deepEqual((yield* get()).snooze, { _tag: 'Until', at: 1_000 })
      assert.deepEqual((yield* listInbox(kernel)).items, [])
      yield* TestClock.adjust('1 second')
      assert.strictEqual((yield* listInbox(kernel)).items[0]?.id, row.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect('resolves source state across recipients, and requires a newer revision to reopen', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const publish = (patch: Partial<typeof notifyPublish.input.Type>) => kernel.invoke(notifyPublish, { ...event, ...patch }).pipe(withInvocation(alice))
      yield* publish({})
      yield* publish({ eventId: 'bob-one', audience: { _tag: 'Participant', participant: 'bob' } })
      const closure = {
        schemaVersion: 1,
        producer: kind.producer,
        kind: kind.id,
        dedupeKey: 'ask',
        sourceRevision: 3,
        resolution: 'resolved',
        resolvedAt: 3,
      } as const
      assert.strictEqual((yield* kernel.invoke(notifyResolve, closure).pipe(withInvocation(bob)))._tag, 'Failed')
      assert.strictEqual((yield* kernel.invoke(notifyResolve, closure).pipe(withInvocation(alice)))._tag, 'Accepted')
      yield* publish({})
      yield* publish({ eventId: 'late', sourceRevision: 2 })
      assert.deepEqual((yield* listInbox(kernel)).items, [])
      assert.deepEqual((yield* listInbox(kernel, {}, bob)).items, [])
      yield* publish({ eventId: 'new', sourceRevision: 4 })
      assert.strictEqual((yield* listInbox(kernel)).items.length, 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an Owner audience reaches only the configured human owner, never the publisher', () =>
    Effect.gen(function* () {
      const owned = (owner: Invocation['participant']) =>
        makeKernelWithBus([threadsPlugin, runsPlugin(), makeInboxPlugin({ notificationKinds: [{ kind, owner: aliceRef }], notificationOwner: owner })])
      const kernel = yield* owned(bob.participant)
      const toOwner = { ...event, audience: { _tag: 'Owner' } } as const
      assert.strictEqual((yield* kernel.invoke(notifyPublish, toOwner).pipe(withInvocation(alice)))._tag, 'Accepted')
      assert.deepEqual((yield* listInbox(kernel)).items, [], 'the publisher is not the owner')
      assert.strictEqual((yield* listInbox(kernel, {}, bob)).items[0]?.title, event.title)
      const agentOwned = yield* owned(claude.participant)
      assert.strictEqual((yield* agentOwned.invoke(notifyPublish, { ...toOwner, eventId: 'agent' }).pipe(withInvocation(alice)))._tag, 'Failed')
    }).pipe(Effect.provide(database)),
  )
})
