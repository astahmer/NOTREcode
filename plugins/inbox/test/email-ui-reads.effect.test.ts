// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schedule, Stream } from 'effect'
import { EmailSettings } from '../src/ui/email.ts'

/** What a by-id call answers: JSON, as the wire carries it. */
type Json = Parameters<KernelClient['Service']['invokeById']>[1]

/** The page's words for an operation this server does not serve, the refusal that hides a section. */
const notServed = (operationId: string) => new OperationDenied({ operationId, by: 'transport', reason: `${operationId} is not exposed by this server` })

/**
 * Before email is set up the `email` plugin is not loaded, so the server serves neither `inbox.email.status` nor
 * `inbox.email.test`. The page takes a section whose island's typed call is refused as not served for a section this
 * person may not see, and hides it: the form that sets email up vanished on the side run (M51). Every call the island
 * makes is by id, so a plugin that is off never reads as a refusal.
 */
describe('Settings › Notifications › Email reads', () => {
  it.live('before email is set up it draws the off form, reaching the email plugin by id only', () =>
    Effect.gen(function* () {
      const typed: Array<string> = []
      const byId: Array<string> = []
      const answers = new Map<string, Json>([
        ['config.get', { settings: [] }],
        ['secrets.list', { secrets: [{ alias: 'SMTP_PASS' }] }],
      ])
      const client = KernelClient.of({
        participant: { id: 'ann', kind: 'human' },
        invoke: operation => Effect.suspend(() => (typed.push(operation.id), Effect.fail(notServed(operation.id)))),
        invokeById: id =>
          Effect.suspend(() => {
            byId.push(id)
            const answer = answers.get(id)
            return answer === undefined ? Effect.fail(notServed(id)) : Effect.succeed(answer)
          }),
        stream: () => Stream.die('unused'),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(EmailSettings, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      yield* Effect.suspend(() => (element.querySelector('[data-email-settings="off"]') === null ? Effect.fail('not yet') : Effect.void)).pipe(
        Effect.retry(Schedule.spaced('10 millis')),
        Effect.timeout('5 seconds'),
      )
      assert.deepStrictEqual(typed, [], 'a typed call to an operation the off plugin does not serve hides the section')
      assert.includeMembers(byId, ['config.get', 'secrets.list', 'inbox.email.status'])
    }).pipe(Effect.scoped),
  )

  it.live('a member who is not the owner is drawn the member form, and reads the relay problem once, in words for a member', () =>
    Effect.gen(function* () {
      const answers = new Map<string, Json>([
        [
          'config.get',
          {
            settings: [{ value: { smtp: { host: 'smtp.example.test' }, from: 'bot@example.test', recipients: { ann: 'ann@example.test' }, mode: 'each' } }],
          },
        ],
        ['secrets.list', { secrets: [] }],
        ['members.me', { participant: 'ann', subject: 'ann', installationOwner: false, enforced: true, memberships: [] }],
        [
          'inbox.email.status',
          {
            address: 'ann@example.test',
            mode: 'each',
            failed: [],
            relay: { reason: 'the owner has to fix them', at: 0, retryAt: 60_000 },
          },
        ],
      ])
      const client = KernelClient.of({
        participant: { id: 'ann', kind: 'human' },
        invoke: operation => Effect.fail(notServed(operation.id)),
        invokeById: id =>
          Effect.suspend(() => {
            const answer = answers.get(id)
            return answer === undefined ? Effect.fail(notServed(id)) : Effect.succeed(answer)
          }),
        stream: () => Stream.die('unused'),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(EmailSettings, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
      yield* Effect.suspend(() => (element.querySelector('[data-email-view="member"]') === null ? Effect.fail('not yet') : Effect.void)).pipe(
        Effect.retry(Schedule.spaced('10 millis')),
        Effect.timeout('5 seconds'),
      )
      assert.isNull(element.querySelector('#email-host'), 'the relay is the owner’s')
      const relay = element.querySelector('#email-relay')?.textContent ?? ''
      assert.include(relay, 'only the owner can fix them')
      assert.notInclude(relay, 'the owner has to fix them', 'the server’s words for members are not said twice over the page’s own')
    }).pipe(Effect.scoped),
  )
})
