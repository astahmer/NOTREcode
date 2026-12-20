import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { NotificationKinds, notifyPublish, notifyRoute, type RouteOutcome, type RouteRequest } from '@notrecode/runtime-contracts/notifications'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Layer, Redacted, Schema, type Scope } from 'effect'
import { routedDeliveryPolicy } from '../src/delivery-policy.ts'
import { drainObserversOnClose } from '../src/drain-observers.ts'
import { EmailText, emailPlugin } from '../src/email/plugin.ts'
import { nodeSmtpConnect } from '../src/email/node.ts'
import { Smtp } from '../src/email/smtp.ts'
import { makeInboxPlugin } from '../src/index.ts'
import { alice, aliceRef, database } from './harness.ts'
import { makeSmtpStub } from './smtp-stub.ts'

const testLayer = Layer.mergeAll(database, NodeServices.layer)
const live = <A, E>(body: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>) => Effect.scoped(body).pipe(Effect.provide(testLayer))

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
const fakeRouter = (state: { email: 'deliver' | 'quiet' | 'off'; readonly asked: Array<RouteRequest> }) =>
  definePlugin({
    id: 'fake-router',
    version: '0.0.0',
    operations: [notifyRoute],
    setup: Effect.succeed([
      contribute(notifyRoute).impl({
        name: 'fake',
        strength: 'default',
        run: request =>
          Effect.sync((): RouteOutcome => {
            state.asked.push(request)
            const channels = request.channels ?? ['in-app', 'email']
            return {
              _tag: 'Routed',
              recipients: [
                {
                  participant: { id: 'alice', kind: 'human', installation: null },
                  channels: channels.map(channel =>
                    channel !== 'email' || state.email === 'deliver'
                      ? { channel, decision: 'deliver', reason: 'preference' }
                      : { channel, decision: 'suppress', reason: state.email === 'quiet' ? 'quiet-hours' : 'default' },
                  ),
                },
              ],
            }
          }),
      }),
    ]),
  })

const setup = (input: { readonly mode: 'each' | 'digest'; readonly email: 'deliver' | 'quiet' | 'off'; readonly digestMillis?: number }) =>
  Effect.gen(function* () {
    const relay = yield* makeSmtpStub
    const router = { email: input.email, asked: [] as Array<RouteRequest> }
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      runsPlugin(),
      makeInboxPlugin({ notificationKinds: [{ kind, owner: aliceRef }], deliveryPolicy: routedDeliveryPolicy }),
      fakeRouter(router),
      // As the built-in entry loads it: a closing runtime lets a running tap finish before storage closes.
      drainObserversOnClose(
        emailPlugin({
          smtp: { host: '127.0.0.1', port: relay.port, security: 'none', username: 'notrecode' },
          password: Effect.succeed(Redacted.make('relay-password')),
          from: 'notrecode <bot@notrecode.test>',
          recipients: { alice: 'alice@example.test' },
          mode: input.mode,
          digestMillis: input.digestMillis ?? 0,
          link: 'https://notre.example.test/',
          connect: nodeSmtpConnect,
          tickMillis: 40,
        }),
        { timeout: '2 seconds' },
      ),
    ])
    const publish = (event: ReturnType<typeof accessEvent>) =>
      Effect.flatMap(kernel.invoke(notifyPublish, event).pipe(withInvocation(alice)), outcome =>
        Effect.sync(() => assert.strictEqual(outcome._tag, 'Accepted')),
      )
    return { kernel, relay, router, publish }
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
        yield* Effect.sleep('250 millis')
        assert.lengthOf(fixture.relay.received, 0)
      }),
    ),
  )

  it.live('quiet hours hold the mail, and the next pass after they end sends it', () =>
    live(
      Effect.gen(function* () {
        const fixture = yield* setup({ mode: 'each', email: 'quiet' })
        yield* fixture.publish(accessEvent('e1'))
        yield* Effect.sleep('250 millis')
        assert.lengthOf(fixture.relay.received, 0, 'held while quiet')
        fixture.router.email = 'deliver'
        const mail = yield* fixture.relay.next
        assert.include(mail.data, 'Subject: A browser asks to sign in')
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
        yield* Effect.sleep('200 millis')
        assert.lengthOf(fixture.relay.received, 1)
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
