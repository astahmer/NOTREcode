import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { NotificationKinds, notifyPublish, notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { migrate } from '@notrecode/storage'
import { threadsPlugin } from '@notrecode/threads'
import { threadsGet } from '@notrecode/threads/contracts'
import { Deferred, Effect, Layer, Queue, Redacted, Schedule, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { Socket } from 'effect/socket'
import { routedDeliveryPolicy } from '../src/delivery-policy.ts'
import { drainObserversOnClose } from '../src/drain-observers.ts'
import { EmailText, emailPlugin } from '../src/email/plugin.ts'
import { nodeSmtpConnect } from '../src/email/node.ts'
import { emailSetAddress, emailStatus, emailTest } from '../src/email/contracts.ts'
import { Smtp, type SmtpConnect } from '../src/email/smtp.ts'
import { makeEmailOutbox, migrations, type OutboxState } from '../src/email/store.ts'
import { entries as exposureEntries } from '../src/exposures.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, createThread, database } from './harness.ts'
import { makeSmtpStub } from './smtp-stub.ts'

const testLayer = Layer.mergeAll(database, NodeServices.layer)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>) => Effect.scoped(body).pipe(Effect.provide(testLayer))

/** Polls `ready` until it holds: the readiness signal a test waits on, failing after five seconds rather than hanging. */
const until = <E, R>(ready: Effect.Effect<boolean, E, R>) =>
  Effect.flatMap(ready, done => (done ? Effect.void : Effect.fail('not yet'))).pipe(Effect.retry(Schedule.spaced('10 millis')), Effect.timeout('5 seconds'))

const kind = NotificationKinds.define({
  id: 'fixture.access',
  title: 'A browser asks to sign in',
  version: 1,
  producer: 'fixture',
  severity: 'blocking',
  payload: Schema.String,
})

/** A center event shaped like web-auth's access request: the subject id is the request id, the label its match code. */
const accessEvent = (eventId: string, title = 'A browser asks to sign in') =>
  ({
    schemaVersion: 1,
    eventId,
    producer: kind.producer,
    kind: kind.id,
    kindVersion: kind.version,
    severity: kind.severity,
    occurredAt: 1,
    audience: { _tag: 'Participant', participant: 'alice' },
    subject: { kind: 'web.access-request', id: `req-${eventId}`, label: 'K7Q2' },
    title,
    body: 'Chrome on Linux at 10.0.0.7 wants a session',
    payload: 'token-9c1d',
    actions: [],
    groupKey: `access-${eventId}`,
  }) satisfies typeof notifyPublish.input.Type

/**
 * A router that answers the email channel the way the test sets it: `deliver` (the person routed this kind to email),
 * `quiet` (their quiet hours hold it) or `off` (email is opt-in and they never turned it on). Every other channel
 * delivers, so the inbox row lands as usual.
 */
const fakeRouter = (state: {
  email: 'deliver' | 'quiet' | 'off'
  readonly asked: Array<RouteRequest>
  readonly people: ReadonlyArray<string>
  /** The installation each question was asked under, as the real router reads a Participant audience's installation from it. */
  readonly installations: Array<string | undefined>
  /** The installation recipients resolve to, as an audience resolver names one; unset reads the caller's, as for a Participant. */
  recipientInstallation?: string
  /** People of other installations the router names as well, each with the installation they live on. */
  readonly remote?: Array<{ readonly id: string; readonly installation: string }>
}) =>
  definePlugin({
    id: 'fake-router',
    version: '0.0.0',
    operations: [notifyRoute],
    setup: Effect.succeed([
      contribute(notifyRoute).impl({
        name: 'fake',
        strength: 'default',
        run: request =>
          Effect.gen(function* () {
            const installation = (yield* CurrentInvocation).participant.installation
            state.asked.push(request)
            state.installations.push(installation)
            const channels = request.channels ?? ['in-app', 'email']
            const decisions = channels.map(channel =>
              channel !== 'email' || state.email === 'deliver'
                ? ({ channel, decision: 'deliver', reason: 'preference' } as const)
                : ({ channel, decision: 'suppress', reason: state.email === 'quiet' ? 'quiet-hours' : 'default' } as const),
            )

            return {
              _tag: 'Routed',
              recipients: [
                ...state.people.map(id => ({
                  participant: { id, kind: 'human', installation: state.recipientInstallation ?? installation ?? null },
                  channels: decisions,
                })),
                ...(state.remote ?? []).map(person => ({
                  participant: { id: person.id, kind: 'human', installation: person.installation },
                  channels: decisions,
                })),
              ],
            } satisfies RouteOutcome
          }),
      }),
    ]),
  })

/** `config.set` as the config plugin serves it, by id, recorded: what a member's own address write asked it for. */
const configSetStub = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  input: Schema.Struct({ key: Schema.String, value: Schema.Json }),
  output: Schema.Struct({}),
})
const configUnsetStub = defineOperation({ id: 'config.unset', kind: 'mutation', input: Schema.Struct({ key: Schema.String }), output: Schema.Struct({}) })

/** The writes `config.set`/`config.unset` received, with who the history would name and whether a grant still applied. */
const configWrites = (writes: Array<{ readonly op: string; readonly key: string; readonly value?: unknown; readonly by: string; readonly granted: boolean }>) =>
  definePlugin({
    id: 'config-stub',
    version: '0',
    operations: [configSetStub, configUnsetStub],
    setup: Effect.succeed([
      contribute(configSetStub).impl({
        name: 'stub',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            writes.push({ op: 'set', ...input, by: (yield* CurrentInvocation).participant.id, granted: (yield* CallerGrant) !== undefined })

            return {}
          }),
      }),
      contribute(configUnsetStub).impl({
        name: 'stub',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            writes.push({ op: 'unset', ...input, by: (yield* CurrentInvocation).participant.id, granted: (yield* CallerGrant) !== undefined })

            return {}
          }),
      }),
    ]),
  })

const setup = (input: {
  readonly mode: 'each' | 'digest'
  readonly email: 'deliver' | 'quiet' | 'off'
  readonly digestMillis?: number
  readonly people?: ReadonlyArray<string>
  /** The connector the plugin dials the relay with; the Node one unless a test breaks it on purpose. */
  readonly connect?: SmtpConnect
  /** The relay of another server over the same database; one of its own unless given. */
  readonly relay?: Effect.Success<typeof makeSmtpStub>
  /** How long one caller waits between two test mails; none here unless a test is about the limit. */
  readonly testEveryMillis?: number
  /** People of other installations the router names too, and the addresses the owner gave for some of them. */
  readonly remote?: Array<{ readonly id: string; readonly installation: string }>
  readonly federatedRecipients?: Readonly<Record<string, Readonly<Record<string, string>>>>
}) =>
  Effect.gen(function* () {
    const relay = input.relay ?? (yield* makeSmtpStub)
    const outbox = makeEmailOutbox({ sql: yield* SqlClient.SqlClient })
    const passes = yield* Queue.unbounded<void>()
    const router: Parameters<typeof fakeRouter>[0] = {
      email: input.email,
      asked: [],
      people: input.people ?? ['alice'],
      installations: [],
      ...(input.remote === undefined ? {} : { remote: input.remote }),
    }
    /** Who may not read which thread: the membership check the real installation runs on `threads.get`. */
    const hidden = { from: new Map<string, ReadonlySet<string>>() }
    const writes: Parameters<typeof configWrites>[0] = []
    const threadAccess = definePlugin({
      id: 'fixture-thread-access',
      version: '1',
      setup: Effect.succeed([
        contribute(threadsGet).admit({
          name: 'thread-access',
          guard: request =>
            Effect.gen(function* () {
              // A reader from another installation is named `id@installation`, as membership tells the two apart.
              const participant = (yield* CurrentInvocation).participant
              const reader = participant.installation === undefined ? participant.id : `${participant.id}@${participant.installation}`

              return hidden.from.get(request.thread)?.has(reader) === true ? Verdict.deny('not shared with you') : Verdict.allow
            }),
        }),
      ]),
    })
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      threadAccess,
      runsPlugin(),
      makeInboxPlugin({ notificationKinds: [{ kind, owner: aliceRef }], deliveryPolicy: routedDeliveryPolicy }),
      fakeRouter(router),
      configWrites(writes),
      // As the built-in entry loads it: a closing runtime lets a running tap finish before storage closes.
      drainObserversOnClose(
        emailPlugin({
          smtp: { host: '127.0.0.1', port: relay.port, security: 'none', username: 'notrecode' },
          password: Effect.succeed(Redacted.make('relay-password')),
          from: 'notrecode <bot@notrecode.test>',
          recipients: { alice: 'alice@example.test', bob: 'bob@example.test' },
          federatedRecipients: input.federatedRecipients,
          mode: input.mode,
          digestMillis: input.digestMillis ?? 0,
          link: 'https://notre.example.test/',
          connect: input.connect ?? nodeSmtpConnect,
          tickMillis: 40,
          testEveryMillis: input.testEveryMillis ?? 0,
          onPass: Effect.asVoid(Queue.offer(passes, undefined)),
        }),
        { timeout: '2 seconds' },
      ),
    ])
    const publish = (event: typeof notifyPublish.input.Type) =>
      Effect.flatMap(kernel.invoke(notifyPublish, event).pipe(withInvocation(alice)), outcome =>
        Effect.sync(() => assert.strictEqual(outcome._tag, 'Accepted')),
      )

    /**
     * Waits for `count` outbox passes to end from now: the one under way, if any, then whole ones. What a test waits on
     * before it says nothing more was mailed, instead of a fixed sleep.
     */
    const passed = (count: number) => Effect.andThen(Queue.clear(passes), Queue.take(passes).pipe(Effect.replicateEffect(count, { discard: true })))
    /** Waits until `count` of the outbox's rows are in `state`: a row held, dropped or refused for good. */
    const rowsIn = (state: OutboxState, count: number) => until(Effect.map(outbox.inState(state), rows => rows.length === count))
    /** Waits until the router was asked about email `count` times: the email tap asks once per event before it queues anything. */
    const emailAsked = (count: number) => until(Effect.sync(() => router.asked.filter(request => request.channels?.join() === 'email').length >= count))

    return { kernel, relay, router, publish, hidden, writes, passed, rowsIn, emailAsked }
  })

describe('email delivery (VISION §6.5)', () => {
  it.live('a kind the person routed to email is mailed once, with the title and label only', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        yield* fixture.publish(accessEvent('e1'))
        const mail = yield* fixture.relay.next
        assert.strictEqual(mail.from, 'bot@notrecode.test')
        assert.deepStrictEqual(mail.to, ['alice@example.test'])
        assert.strictEqual(mail.user, 'notrecode', 'AUTH PLAIN with the configured user')
        assert.include(mail.data, 'Subject: A browser asks to sign in')
        assert.include(mail.data, 'K7Q2', 'the match code a person compares, as on the desktop')
        assert.include(mail.data, 'https://notre.example.test/')
        assert.notInclude(mail.data, 'req-e1', 'no request id')
        assert.notInclude(mail.data, 'token-9c1d', 'no payload or token')
        assert.notInclude(mail.data, '10.0.0.7', 'no body')
        assert.isTrue(fixture.router.asked.some(request => request.channels?.join() === 'email'))

        // The same event published again (a retry) mails nobody twice.
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        const second = yield* fixture.relay.next
        assert.include(second.data, 'Subject: Second request')
        assert.strictEqual(fixture.relay.received.length, 2)
      }),
    ),
  )

  it.live('email is off unless routed: an opt-in channel the router suppresses sends nothing', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'off' })
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.emailAsked(1)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 0)
      }),
    ),
  )

  it.live('quiet hours hold the mail, and the next pass after they end sends it', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'quiet' })
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.rowsIn('held', 1)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 0, 'held while quiet')
        fixture.router.email = 'deliver'
        const mail = yield* fixture.relay.next
        assert.include(mail.data, 'Subject: A browser asks to sign in')
      }),
    ),
  )

  it.live('a mail goes only to a recipient who can read the thread the event is about, as the inbox row does', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver', people: ['alice', 'bob'] })
        const thread = yield* createThread(fixture.kernel, { title: 'Payroll' })
        // The router names both, as an audience resolver might; alice cannot read the thread, bob can.
        fixture.hidden.from.set(thread.id, new Set(['alice']))
        const event = accessEvent('e1')
        yield* fixture.publish({ ...event, audience: { _tag: 'Participant', participant: 'bob' }, subject: { ...event.subject, thread: thread.id } })
        const mail = yield* fixture.relay.next
        assert.deepStrictEqual(mail.to, ['bob@example.test'])
        yield* fixture.passed(2)
        assert.deepStrictEqual(
          fixture.relay.received.map(received => received.to),
          [['bob@example.test']],
          'alice gets no mail about a thread she cannot open',
        )
      }),
    ),
  )

  it.live('a mail held through quiet hours is not sent once its thread is no longer readable', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'quiet' })
        const thread = yield* createThread(fixture.kernel, { title: 'Payroll' })
        const event = accessEvent('e1')
        yield* fixture.publish({ ...event, subject: { ...event.subject, thread: thread.id } })
        yield* fixture.rowsIn('held', 1)
        // Unshared while the mail waited: when quiet hours end it is dropped, never sent.
        fixture.hidden.from.set(thread.id, new Set(['alice']))
        fixture.router.email = 'deliver'
        yield* fixture.rowsIn('dropped', 1)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 0)
      }),
    ),
  )

  it.live('a digest gathers what arrived in its window into one mail', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'digest', email: 'deliver', digestMillis: 300 })
        yield* fixture.publish(accessEvent('e1', 'First request'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        const mail = yield* fixture.relay.next
        assert.include(mail.data, 'Subject: 2 notifications from notrecode')
        assert.include(mail.data, '- First request (K7Q2)')
        assert.include(mail.data, '- Second request (K7Q2)')
        yield* fixture.passed(3)
        assert.lengthOf(fixture.relay.received, 1)
      }),
    ),
  )
})

describe('email delivery follow-ups (M51)', () => {
  it.live('a mail the relay refuses for good (5xx) is marked failed with its answer and never tried again', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.rcpt = '550 5.1.1 <alice@example.test>: mailbox unavailable'
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.rowsIn('failed', 1)
        yield* fixture.passed(3)
        assert.strictEqual(fixture.relay.attempts.count, 1, 'one submission; the 40 ms passes after it leave the row alone')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.strictEqual(status.address, 'alice@example.test')
        assert.lengthOf(status.failed, 1)
        assert.strictEqual(status.failed[0]?.title, 'A browser asks to sign in')
        assert.include(status.failed[0]?.reason ?? '', '550 5.1.1')
        // The relay taking mail again does not resurrect a mail it refused for good.
        fixture.relay.refuse.rcpt = undefined
        yield* fixture.passed(3)
        assert.lengthOf(fixture.relay.received, 0)
      }),
    ),
  )

  it.live('a refusal for now (4xx) is tried again and sent once the relay takes it', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.rcpt = '451 4.3.0 try again later'
        yield* fixture.publish(accessEvent('e1'))
        yield* until(Effect.sync(() => fixture.relay.attempts.count > 1))
        assert.isAbove(fixture.relay.attempts.count, 1, 'retried')
        fixture.relay.refuse.rcpt = undefined
        const mail = yield* fixture.relay.next
        assert.include(mail.data, 'Subject: A browser asks to sign in')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.lengthOf(status.failed, 0)
      }),
    ),
  )

  it.live('a digest the relay refuses for good fails every mail in it, once', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'digest', email: 'deliver', digestMillis: 100 })
        fixture.relay.refuse.rcpt = '554 5.7.1 relaying denied'
        yield* fixture.publish(accessEvent('e1', 'First request'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        yield* fixture.rowsIn('failed', 2)
        yield* fixture.passed(3)
        assert.strictEqual(fixture.relay.attempts.count, 1)
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.sameMembers(
          status.failed.map(mail => mail.title),
          ['First request', 'Second request'],
        )
      }),
    ),
  )

  it.live('a send that dies is one mail retried later, never the end of the pass for the others', () =>
    live(
      Effect.gen(function* () {
        // The next dial dies (a bug in a connector, not a relay answer) while the switch is set.
        const breaks = { next: false }
        const fixture = yield* setup({
          mode: 'each',
          email: 'quiet',
          connect: options => (breaks.next ? Effect.suspend(() => ((breaks.next = false), Effect.die(new Error('connector bug')))) : nodeSmtpConnect(options)),
        })
        // Both held through quiet hours, so one pass releases and sends them in order.
        yield* fixture.publish(accessEvent('e1', 'First request'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        yield* fixture.rowsIn('held', 2)
        breaks.next = true
        fixture.router.email = 'deliver'
        const first = yield* fixture.relay.next
        assert.include(first.data, 'Subject: Second request', 'the pass went on past the mail whose send died')
        const second = yield* fixture.relay.next
        assert.include(second.data, 'Subject: First request', 'and the one that died is sent by a later pass')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.lengthOf(status.failed, 0, 'a defect is never a refusal for good')
      }),
    ),
  )

  it.live('a relay that refuses the login keeps every mail queued, stops the pass, says why, and sends once it takes it', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.auth = '535 5.7.8 authentication failed'
        yield* fixture.publish(accessEvent('e1', 'First request'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        yield* fixture.emailAsked(2)
        yield* fixture.passed(10)
        // Ten 40 ms passes, two mails each, would dial twenty times; one dial per pass, backing off, dials a handful.
        assert.isAtMost(fixture.relay.attempts.sessions, 5, 'one refused login ends the pass, and the next waits longer')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.lengthOf(status.failed, 0, 'no mail is refused for good: the server settings are')
        assert.include(status.relay?.reason ?? '', '535 5.7.8')
        fixture.relay.refuse.auth = undefined
        const first = yield* fixture.relay.next.pipe(Effect.timeout('3 seconds'))
        const second = yield* fixture.relay.next.pipe(Effect.timeout('3 seconds'))
        assert.sameMembers(
          [first.data, second.data].map(data => /Subject: (.*)/.exec(data)?.[1]),
          ['First request', 'Second request'],
        )
        const after = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.isNull(after.relay, 'a mail the relay took clears the problem')
      }),
    ),
  )

  it.live('a sender the relay refuses (5xx at MAIL FROM) is a settings problem, never a mail refused for good', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.mail = '550 5.7.1 sender not allowed'
        yield* fixture.publish(accessEvent('e1'))
        yield* until(Effect.map(fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice)), status => status.relay !== null))
        yield* fixture.passed(2)
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.lengthOf(status.failed, 0)
        assert.include(status.relay?.reason ?? '', '550 5.7.1')
        fixture.relay.refuse.mail = undefined
        const mail = yield* fixture.relay.next.pipe(Effect.timeout('3 seconds'))
        assert.include(mail.data, 'Subject: A browser asks to sign in')
      }),
    ),
  )

  it.live('a held mail is asked about again under the installation its first answer came from', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'quiet', federatedRecipients: { laptop: { alice: 'alice@laptop.test' } } })
        // The first answer names alice on installation `laptop` (as an audience resolver would); the release must be asked as that.
        fixture.router.recipientInstallation = 'laptop'
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.rowsIn('held', 1)
        fixture.router.email = 'deliver'
        yield* fixture.relay.next
        const emailAsks = fixture.router.asked.flatMap((request, index) => (request.channels?.join() === 'email' ? [fixture.router.installations[index]] : []))
        assert.isAbove(emailAsks.length, 1, 'asked when published, and again for the held row')
        const reasks = emailAsks.slice(1)
        assert.deepStrictEqual(new Set(reasks), new Set(['laptop']), 'the same rules and quiet hours decide the release')
      }),
    ),
  )

  it.live('the test mail goes to the caller alone, through the relay, and names the router answer', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'digest', email: 'off', digestMillis: 60_000 })
        const sent = yield* fixture.kernel.invoke(emailTest, { kind: 'fixture.access' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(sent, { to: 'alice@example.test', state: 'sent', reason: null, routed: { decision: 'suppress', reason: 'default' } })
        const mail = yield* fixture.relay.next
        assert.deepStrictEqual(mail.to, ['alice@example.test'])
        assert.include(mail.data, 'Subject: Test notification')
        assert.isTrue(
          fixture.router.asked.some(request => request.kind === 'fixture.access' && request.channels?.join() === 'email'),
          'the router was asked about email for that kind',
        )

        fixture.relay.refuse.rcpt = '550 5.1.1 mailbox unavailable'
        const refused = yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice))
        assert.strictEqual(refused.state, 'failed')
        assert.include(refused.reason ?? '', '550 5.1.1')
        assert.strictEqual(refused.failure, 'mail')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.include(status.failed[0]?.reason ?? '', '550 5.1.1', 'the refusal reads in Settings too')

        const nobody = yield* Effect.flip(fixture.kernel.invoke(emailTest, {}).pipe(withInvocation({ ...alice, participant: { id: 'carol', kind: 'human' } })))
        assert.strictEqual(nobody._tag, 'EmailAddressMissing')
      }),
    ),
  )

  it.live('one caller sends at most one test mail per window; another person still may', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'off', testEveryMillis: 30_000 })
        assert.strictEqual((yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice))).state, 'sent')
        const again = yield* Effect.flip(fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice)))
        assert.strictEqual(again._tag, 'EmailTestTooSoon')
        if (again._tag === 'EmailTestTooSoon') assert.isAtLeast(again.retryInSeconds, 29)
        const bob = { ...alice, participant: { id: 'bob', kind: 'human' as const } }
        assert.strictEqual((yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(bob))).state, 'sent', 'the window is per caller')
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 2, 'the refused test never reached the relay')
      }),
    ),
  )

  it.live('a test mail the relay cannot take for now, or whose settings it refuses, is never listed as refused for good', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'off' })
        fixture.relay.refuse.rcpt = '451 4.3.0 try again later'
        const later = yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice))
        assert.strictEqual(later.state, 'failed')
        assert.strictEqual(later.failure, 'later', 'a refusal for now is named as one')
        fixture.relay.refuse.rcpt = undefined
        fixture.relay.refuse.auth = '535 5.7.8 authentication failed'
        const login = yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice))
        assert.strictEqual(login.failure, 'relay', 'a refused login is the settings, not the address')
        const status = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.lengthOf(status.failed, 0, 'neither is listed as refused for good')
        assert.include(status.relay?.reason ?? '', '535 5.7.8', 'the settings problem reads in Settings')
        fixture.relay.refuse.auth = undefined
        const sent = yield* fixture.kernel.invoke(emailTest, {}).pipe(withInvocation(alice))
        assert.strictEqual(sent.state, 'sent')
        assert.isNull((yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))).relay, 'a test the relay took clears it')
      }),
    ),
  )
})

/** Installation B's id, as federation names one: `alice` there is not the `alice` who lives here. */
const installationB = 'did:key:z6MkInstallationB'
const aliceOfB = { ...alice, participant: { id: 'alice', kind: 'human' as const, installation: installationB } }

describe('email identity is a participant and an installation (PR #82 review)', () => {
  it.live('an alice from another installation without an address of her own gets no mail, never the local alice’s', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver', people: [], remote: [{ id: 'alice', installation: installationB }] })
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.emailAsked(1)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 0, 'alice@B is not alice: no mail to alice@example.test')
      }),
    ),
  )

  it.live('the local alice and alice from another installation each get their own mail, at their own address, once', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({
          mode: 'each',
          email: 'deliver',
          remote: [{ id: 'alice', installation: installationB }],
          federatedRecipients: { [installationB]: { alice: 'alice@b.test' } },
        })
        yield* fixture.publish(accessEvent('e1'))
        const first = yield* fixture.relay.next
        const second = yield* fixture.relay.next
        assert.sameDeepMembers([first.to, second.to], [['alice@example.test'], ['alice@b.test']], 'one row each, not one row for the id')
        // A re-publish is still deduplicated, per person.
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.emailAsked(2)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 2)
      }),
    ),
  )

  it.live('a digest never gathers a federated namesake’s mail into the local person’s', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({
          mode: 'digest',
          email: 'deliver',
          digestMillis: 150,
          remote: [{ id: 'alice', installation: installationB }],
          federatedRecipients: { [installationB]: { alice: 'alice@b.test' } },
        })
        yield* fixture.publish(accessEvent('e1', 'First request'))
        yield* fixture.publish(accessEvent('e2', 'Second request'))
        const first = yield* fixture.relay.next
        const second = yield* fixture.relay.next
        assert.sameDeepMembers([first.to, second.to], [['alice@example.test'], ['alice@b.test']])
        for (const mail of [first, second]) assert.include(mail.data, 'Subject: 2 notifications from notrecode')
      }),
    ),
  )

  it.live('the read check is asked as the person with their installation: a thread hidden from alice@B mails only the local alice', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({
          mode: 'each',
          email: 'deliver',
          remote: [{ id: 'alice', installation: installationB }],
          federatedRecipients: { [installationB]: { alice: 'alice@b.test' } },
        })
        const thread = yield* createThread(fixture.kernel, { title: 'Payroll' })
        fixture.hidden.from.set(thread.id, new Set([`alice@${installationB}`]))
        const event = accessEvent('e1')
        yield* fixture.publish({ ...event, subject: { ...event.subject, thread: thread.id } })
        const mail = yield* fixture.relay.next
        assert.deepStrictEqual(mail.to, ['alice@example.test'])
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 1, 'alice@B cannot open the thread, so she gets no mail about it')
      }),
    ),
  )

  it.live('alice from another installation saves, reads and tests her own row, never the local alice’s', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'off' })
        const asRemote = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(withInvocation(aliceOfB), Effect.provideService(CallerGrant, new Set([emailSetAddress.id, emailStatus.id, emailTest.id])))
        const status = yield* asRemote(fixture.kernel.invoke(emailStatus, {}))
        assert.isNull(status.address, 'the local alice’s address is not hers')
        const missing = yield* Effect.flip(asRemote(fixture.kernel.invoke(emailTest, {})))
        assert.strictEqual(missing._tag, 'EmailAddressMissing', 'a test mail never goes to the local alice')
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 0)
        yield* asRemote(fixture.kernel.invoke(emailSetAddress, { address: 'alice@b.test' }))
        assert.deepStrictEqual(fixture.writes, [
          { op: 'set', key: `inbox.email.federatedRecipients.${installationB}.alice`, value: 'alice@b.test', by: 'alice', granted: false },
        ])
      }),
    ),
  )

  // A second server, or a plugin generation still finishing, read the same queued row and mailed it too.
  for (const starts of ['plugin generation', 'server'] as const)
    it.live(`a mail being sent while a new ${starts} starts is mailed once`, () =>
      live(
        Effect.gen(function* () {
          const dialled = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          // Only the first dial waits: a second loop that sends the same mail gets through at once.
          const slowFirst: SmtpConnect = options =>
            Effect.gen(function* () {
              if (yield* Deferred.succeed(dialled, undefined)) yield* Deferred.await(release)

              return yield* nodeSmtpConnect(options)
            })
          const first = yield* setup({ mode: 'each', email: 'deliver', connect: slowFirst })
          yield* Effect.forkScoped(first.publish(accessEvent('e1')))
          yield* Deferred.await(dialled)
          // The first loop is held in its send, so these passes are the other loop's.
          if (starts === 'server') yield* (yield* setup({ mode: 'each', email: 'deliver', relay: first.relay })).passed(2)
          else yield* Effect.andThen(first.kernel.refresh(), first.passed(2))
          assert.lengthOf(first.relay.received, 0, `the new ${starts} leaves the mail to its sender`)
          yield* Deferred.succeed(release, undefined)
          yield* first.relay.next
          yield* first.rowsIn('sent', 1)
          yield* first.passed(2)
          assert.lengthOf(first.relay.received, 1)
        }),
      ),
    )

  it.live('a mail whose sender died is shown as unconfirmed and not sent again; one still being sent is left alone', () =>
    live(
      Effect.gen(function* () {
        const outbox = makeEmailOutbox({ sql: yield* SqlClient.SqlClient })
        yield* migrate({ plugin: 'email', migrations })
        const who = { participant: 'alice', installation: null }
        const queue = (eventKey: string) =>
          outbox.add({
            ...who,
            eventKey,
            kind: kind.id,
            severity: 'blocking',
            subject: { kind: 'web.access-request', id: eventKey },
            thread: null,
            label: null,
            title: eventKey,
            state: 'queued',
            at: 1,
          })
        yield* queue('died')
        yield* queue('sending')
        // What a server killed in the middle of a send leaves behind, and what one that is still sending holds.
        yield* outbox.claim({ ...who, eventKeys: ['died'], at: 1 })
        yield* outbox.claim({ ...who, eventKeys: ['sending'], at: 8_000_000_000_000 })

        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        yield* fixture.rowsIn('uncertain', 1)
        yield* fixture.passed(2)
        assert.strictEqual(fixture.relay.attempts.sessions, 0)
        yield* fixture.rowsIn('sending', 1)
        const { failed } = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          failed.map(mail => mail.title),
          ['died'],
        )
        assert.include(failed[0]?.reason, 'may have arrived')
      }),
    ),
  )

  it.live('a mail the relay took without confirming it is shown as unconfirmed, not sent every minute', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.hangUpAfterData = true
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.relay.next
        yield* fixture.rowsIn('uncertain', 1)
        yield* fixture.passed(2)
        assert.lengthOf(fixture.relay.received, 1)
        const { failed } = yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))
        assert.include(failed[0]?.reason, 'may have arrived')
      }),
    ),
  )

  it.live('a server that stops before it handed a mail over puts it back for the next one', () =>
    live(
      Effect.gen(function* () {
        const outbox = makeEmailOutbox({ sql: yield* SqlClient.SqlClient })
        const dialled = yield* Deferred.make<void>()
        yield* Effect.scoped(
          Effect.gen(function* () {
            // Held first, so the outbox's own loop sends it, not the publish.
            const fixture = yield* setup({ mode: 'each', email: 'quiet', connect: () => Effect.andThen(Deferred.succeed(dialled, undefined), Effect.never) })
            yield* fixture.publish(accessEvent('e1'))
            yield* fixture.rowsIn('held', 1)
            fixture.router.email = 'deliver'
            yield* Deferred.await(dialled)
          }),
        )
        assert.lengthOf(yield* outbox.inState('queued'), 1)
      }),
    ),
  )

  it.live('a refusal for good is listed to the person it was for: the local alice’s is not alice@B’s', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'deliver' })
        fixture.relay.refuse.rcpt = '550 5.1.1 <alice@example.test>: mailbox unavailable'
        yield* fixture.publish(accessEvent('e1'))
        yield* fixture.rowsIn('failed', 1)
        assert.lengthOf((yield* fixture.kernel.invoke(emailStatus, {}).pipe(withInvocation(alice))).failed, 1)
        const remote = yield* fixture.kernel
          .invoke(emailStatus, {})
          .pipe(withInvocation(aliceOfB), Effect.provideService(CallerGrant, new Set([emailStatus.id])))
        assert.lengthOf(remote.failed, 0)
      }),
    ),
  )
})

describe('a member’s own address (M51)', () => {
  it.live('a remote member saves and clears their own address, and only theirs', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'off' })
        const josselin = { ...alice, participant: { id: 'josselin', kind: 'human' as const } }
        const asMember = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(withInvocation(josselin), Effect.provideService(CallerGrant, new Set([emailSetAddress.id, emailStatus.id])))
        const saved = yield* asMember(fixture.kernel.invoke(emailSetAddress, { address: 'josselin@home.test' }))
        assert.deepStrictEqual(saved, { address: 'josselin@home.test' })
        const cleared = yield* asMember(fixture.kernel.invoke(emailSetAddress, { address: null }))
        assert.deepStrictEqual(cleared, { address: null })
        assert.deepStrictEqual(fixture.writes, [
          { op: 'set', key: 'inbox.email.recipients.josselin', value: 'josselin@home.test', by: 'josselin', granted: false },
          { op: 'unset', key: 'inbox.email.recipients.josselin', by: 'josselin', granted: false },
        ])

        // As a transport calls it: the input decoded against the operation's Schema before the implementation runs.
        const header = yield* asMember(fixture.kernel.invokeEncoded(emailSetAddress.id, { address: 'a@b.test>\r\nRCPT TO:<c@d.test' })).pipe(Effect.flip)
        assert.strictEqual(header._tag, 'InvalidInput', 'an address that could close the envelope never reaches the file')
        const dotted = yield* fixture.kernel
          .invoke(emailSetAddress, { address: 'x@home.test' })
          .pipe(
            withInvocation({ ...alice, participant: { id: 'smtp.host', kind: 'human' } }),
            Effect.provideService(CallerGrant, new Set([emailSetAddress.id])),
            Effect.flip,
          )
        assert.strictEqual(dotted._tag, 'EmailAddressRefused', 'an id with a dot would name another key')
        assert.lengthOf(fixture.writes, 2)
      }),
    ),
  )
})

describe('the SMTP client', () => {
  it.live('a relay that accepts the connection and never answers fails the send instead of holding it forever', () =>
    live(
      Effect.gen(function* () {
        const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
        yield* Effect.forkScoped(server.run(() => Effect.never))
        const address = server.address
        if (address._tag === 'UnixPathAddress') return assert.fail('no TCP port')
        const sent = yield* Effect.flip(
          Smtp.send({
            connect: nodeSmtpConnect,
            server: { host: '127.0.0.1', port: address.port, security: 'none' },
            message: { from: 'bot@notrecode.test', to: 'alice@example.test', subject: 'x', text: 'x' },
            now: new Date(0),
            messageId: 'm1@notrecode',
            timeout: '200 millis',
          }),
        )
        assert.strictEqual(sent.step, 'timeout')
      }),
    ),
  )
})

describe('a password travels in the clear to this machine only (PR #82 review)', () => {
  it('reads loopback strictly: 127.0.0.0/8 and ::1 as addresses, localhost by name, nothing that only looks like one', () => {
    for (const host of [
      '127.0.0.1',
      '127.255.255.254',
      '127.0.0.2',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '0::1',
      '::ffff:127.0.0.1',
      'localhost',
      'LocalHost',
      'localhost.',
    ])
      assert.isTrue(Smtp.loopback(host), host)
    for (const host of [
      '127.0.0.1.nip.io',
      '127.evil.test',
      '127.0.0.01',
      '127.0.0.256',
      '127.1',
      '10.0.0.1',
      '128.0.0.1',
      '::2',
      '::ffff:10.0.0.1',
      '[::1',
      'localhost.evil.test',
      'evil-localhost',
      'smtp.example.test',
    ])
      assert.isFalse(Smtp.loopback(host), host)
  })

  it.effect('a password is never sent without TLS to another host, however it is spelled; a loopback relay still dials', () =>
    Effect.gen(function* () {
      const dialed: Array<string> = []
      const connect: SmtpConnect = input =>
        Effect.suspend(() => {
          dialed.push(input.host)
          return Effect.fail(new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: 'Unknown', cause: 'no relay in this test' }) }))
        })
      const sendTo = (host: string) =>
        Effect.flip(
          Smtp.send({
            connect,
            server: { host, port: 25, security: 'none', username: 'notrecode', password: Redacted.make('relay-password') },
            message: { from: 'bot@notrecode.test', to: 'alice@example.test', subject: 'x', text: 'x' },
            now: new Date(0),
            messageId: 'm1@notrecode',
          }),
        )
      for (const host of ['127.0.0.1.nip.io', '127.evil.test', '10.0.0.1']) {
        const refused = yield* sendTo(host)
        assert.strictEqual(refused.step, 'auth', host)
        assert.isTrue(refused.settings, 'the settings, not the mail, are wrong')
      }
      assert.deepStrictEqual(dialed, [], 'nothing was dialed, so no password left the machine')
      for (const host of ['127.0.0.1', '[::1]', 'localhost']) assert.strictEqual((yield* sendTo(host)).step, 'connect', host)
      assert.deepStrictEqual(dialed, ['127.0.0.1', '::1', 'localhost'], 'a bracketed IPv6 host is dialed as the address')
    }),
  )
})

describe('the SMTP message', () => {
  it('keeps a header on one line, encodes a non-ASCII subject and doubles a leading dot', () => {
    const rendered = Smtp.render({
      from: 'notrecode <bot@notrecode.test>',
      to: 'alice@example.test',
      subject: 'Évaluation\r\nBcc: someone@evil.test',
      text: 'line\n.hidden',
      date: new Date(0),
      messageId: 'm1@notrecode',
    })
    assert.notInclude(rendered, '\r\nBcc:')
    assert.include(rendered, 'Subject: =?UTF-8?B?')
    assert.include(rendered, '\r\n..hidden')
  })

  it('a mail names the link and how to stop it', () => {
    assert.deepStrictEqual(EmailText.one({ title: 'Build failed', label: null }, undefined).text.split('\n'), [
      'Build failed',
      '',
      'Open notrecode to see the details.',
      'You get this mail because your Notification rules send these notifications to email; change that in Settings › Notification rules.',
    ])
  })
})

describe('`notre inbox email test`', () => {
  it('says what the relay answered once: the reason already names the relay', () => {
    const entry = exposureEntries.find(exposure => exposure._tag === 'Tool' && exposure.operation === 'inbox.email.test')
    const spec = entry?._tag === 'Tool' ? entry.render : undefined
    assert.isDefined(spec)
    const output = {
      to: 'ann@example.test',
      state: 'failed',
      reason: 'the relay answered 553 5.7.1 sender address rejected',
      failure: 'relay',
      routed: { decision: 'suppress', reason: 'default' },
    }
    const lines = (renderOutput({ spec: spec!, output, input: {} })?.lines ?? []).map(line => line.text)
    assert.include(lines, 'the relay answered 553 5.7.1 sender address rejected')
    assert.notInclude(lines.join('\n'), 'the relay answered: the relay answered')
  })
})
