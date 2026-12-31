import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { inboxList, type InboxItem } from '@notrecode/inbox/contracts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { Duration, Effect, Exit, Option, Schedule } from 'effect'
import { accountsAdd, accountsList, accountsSignIn } from '../src/contracts.ts'
import { deviceLoginNotificationKinds, deviceLoginWaitingKind } from '../src/device-login-notification.ts'
import { accountsKernel } from './harness.ts'

/**
 * M69 (D157): the waiting sign-in notice is raised by a real surface, `accounts.signIn` with `mode: 'device'` (`notre
 * accounts login <id> --mode device`), not by calling the producer by hand. A person who is not at the machine (a remote
 * owner, a phone) asks for a sign-in the server's own official CLI runs with its documented device flow; the call answers
 * the page and the one-time code to that caller only, and the `ai-accounts` producer raises the blocking notice in that
 * caller's inbox, so their routes reach them while the code waits. A repeat by the same person reads the same login, a
 * second person is refused while it waits, and once the login ends the notice is closed.
 *
 * The fixture stands where the trusted configured binary stands (`fixtures/fake-device-login.mjs`), so the real adapter
 * runs through the real spawner and no test contacts a provider.
 */

const owner = { id: 'owner', kind: 'human' } as const
const alice = { id: 'alice', kind: 'human' } as const
const fixture = new URL('./fixtures/fake-device-login.mjs', import.meta.url).pathname
/** A call that came over the transport: the caller holds a grant, so it is not the terminal of the serving process. */
const remote =
  (participant: typeof owner | typeof alice) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({ participant, scope: {}, correlationId: `device-surface-${participant.id}` }),
      Effect.provideService(CallerGrant, new Set(['accounts.signIn', 'inbox.list'])),
    )

/** The fixture reads its mode from the environment it inherits: one variable per test, put back when the scope ends. */
const withMode = (mode: string, email?: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const env = globalThis.process.env
      const saved = [env['FAKE_DEVICE_LOGIN_MODE'], env['FAKE_DEVICE_LOGIN_CODE'], env['FAKE_DEVICE_LOGIN_EMAIL']] as const
      env['FAKE_DEVICE_LOGIN_MODE'] = mode
      env['FAKE_DEVICE_LOGIN_CODE'] = 'WXYZ-2345'
      if (email === undefined) delete env['FAKE_DEVICE_LOGIN_EMAIL']
      else env['FAKE_DEVICE_LOGIN_EMAIL'] = email
      return saved
    }),
    saved =>
      Effect.sync(() => {
        const names = ['FAKE_DEVICE_LOGIN_MODE', 'FAKE_DEVICE_LOGIN_CODE', 'FAKE_DEVICE_LOGIN_EMAIL'] as const
        names.forEach((name, index) => {
          const value = saved[index]
          if (value === undefined) delete globalThis.process.env[name]
          else globalThis.process.env[name] = value
        })
      }),
  )

const kernelWithInbox = accountsKernel({
  accounts: { cli: { codex: { binary: fixture } }, probeOnSelect: false },
  plugins: [threadsPlugin, runsPlugin(), makeInboxPlugin({ notificationOwner: owner, notificationKinds: deviceLoginNotificationKinds })],
})

const notices = (kernel: KernelShape, participant: typeof owner | typeof alice) =>
  kernel
    .invoke(inboxList, { status: 'all' as const })
    .pipe(remote(participant))
    .pipe(
      Effect.orDie,
      Effect.map(listed => listed.items.filter((item: InboxItem) => item.notification?.kind === deviceLoginWaitingKind.id)),
    )

const eventually = <A>(read: Effect.Effect<A>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(50)) }),
    Effect.timeoutOption(Duration.seconds(10)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

describe('a device sign-in asked for from another device', () => {
  it.live(
    'answers the page and the code to its caller and raises the waiting notice in their inbox only',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* withMode('hang')
          const { kernel } = yield* kernelWithInbox
          yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })

          const login = yield* kernel.invoke(accountsSignIn, { account: 'codex-1', mode: 'device' }).pipe(remote(owner))
          assert.strictEqual(login.device?.state, 'waiting', JSON.stringify(login))
          assert.strictEqual(login.device?.verificationUri, 'https://auth.openai.com/codex/device')
          assert.strictEqual(login.device?.userCode, 'WXYZ-2345')
          assert.isTrue(login.device?.notified, 'the notice was accepted by the center')
          const receipt = login.device?.receipt ?? ''
          assert.match(receipt, /^dl_[0-9a-z]{16}$/u)

          const [row, ...more] = yield* notices(kernel, owner)
          assert.lengthOf(more, 0)
          assert.strictEqual(row?.participant.id, owner.id)
          assert.strictEqual(row?.notification?.producer, 'ai-accounts')
          assert.strictEqual(row?.notification?.severity, 'blocking')
          assert.include(row?.body, receipt)
          assert.include(row?.body, 'notre accounts sign-in codex-1 --mode device')
          assert.notInclude(row?.body, 'WXYZ-2345', 'a notice never carries the code')
          assert.notInclude(row?.title ?? '', 'WXYZ-2345')
          assert.lengthOf(yield* notices(kernel, alice), 0, 'addressed to the caller, not to anyone else')

          // The same person asking again reads the same login: no second child, no second row.
          const again = yield* kernel.invoke(accountsSignIn, { account: 'codex-1', mode: 'device' }).pipe(remote(owner))
          assert.strictEqual(again.device?.receipt, receipt)
          assert.strictEqual(again.device?.userCode, 'WXYZ-2345')
          assert.lengthOf(yield* notices(kernel, owner), 1)

          // Someone else is refused while it waits: the code is the caller's, and one login per account runs at once.
          const other = yield* Effect.exit(kernel.invoke(accountsSignIn, { account: 'codex-1', mode: 'device' }).pipe(remote(alice)))
          assert.isTrue(Exit.isFailure(other))
          assert.include(JSON.stringify(other), 'already waiting')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'closes the notice once the login ended',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* withMode('declined')
          const { kernel } = yield* kernelWithInbox
          yield* kernel.invoke(accountsAdd, { id: 'codex-2', kind: 'codex' })

          const login = yield* kernel.invoke(accountsSignIn, { account: 'codex-2', mode: 'device' }).pipe(remote(owner))
          assert.isDefined(login.device)

          const [row] = yield* eventually(
            notices(kernel, owner),
            rows => rows.length === 1 && rows[0]?.resolution === 'expired',
            'the waiting notice was closed as expired when the login was declined',
          )
          assert.include(row?.body, login.device?.receipt ?? 'no receipt')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'records an approved login on the account and closes its notice as resolved',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* withMode('split')
          const { kernel } = yield* kernelWithInbox
          yield* kernel.invoke(accountsAdd, { id: 'codex-3', kind: 'codex' })

          const login = yield* kernel.invoke(accountsSignIn, { account: 'codex-3', mode: 'device' }).pipe(remote(owner))
          assert.isDefined(login.device)
          const [row] = yield* eventually(
            notices(kernel, owner),
            rows => rows[0]?.resolution === 'resolved',
            'the notice of an approved login was closed as resolved',
          )
          assert.include(row?.body, login.device?.receipt ?? 'no receipt')
          const [view] = yield* kernel.invoke(accountsList, {})
          assert.strictEqual(view?.auth?.state, 'authenticated', 'the CLI status read after the login is what the card shows')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'does not record a login as someone other than the account expects, and closes its notice as expired',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // The person approving the code signs in with whatever provider account their browser holds: the expected
          // identity an interactive login enforces must hold here too, or routing would spend someone else's plan.
          yield* withMode('split', 'alice@example.com')
          const { kernel } = yield* kernelWithInbox
          yield* kernel.invoke(accountsAdd, { id: 'codex-5', kind: 'codex', expectedIdentity: 'bob@example.com' })

          const login = yield* kernel.invoke(accountsSignIn, { account: 'codex-5', mode: 'device' }).pipe(remote(owner))
          assert.isDefined(login.device)
          const [row] = yield* eventually(
            notices(kernel, owner),
            rows => rows[0]?.resolution !== undefined && rows[0]?.resolution !== null,
            'the notice of the mismatched login was closed',
          )
          assert.strictEqual(row?.resolution, 'expired', 'a login as another identity did not sign the account in')
          const [view] = yield* kernel.invoke(accountsList, {})
          assert.strictEqual(view?.auth?.state, 'unauthenticated', 'a mismatched login is not left recorded as signed in')
          assert.include(view?.auth?.detail ?? '', 'bob@example.com')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'is refused in a one-shot process, whose exit would stop the CLI the code belongs to',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // `notre accounts sign-in <id> --mode device` without `--remote` boots this process's own runtime, which ends
          // when the call answers: the code it printed would point at a CLI that is already gone.
          yield* withMode('hang')
          const { kernel } = yield* kernelWithInbox.pipe(Effect.provideService(HostLifetime, { submitOnly: true }))
          yield* kernel.invoke(accountsAdd, { id: 'codex-4', kind: 'codex' })
          const refused = yield* Effect.flip(kernel.invoke(accountsSignIn, { account: 'codex-4', mode: 'device' }).pipe(remote(owner)))
          assert.strictEqual(refused._tag, 'InvalidAccount')
          assert.include(refused.hint, '--remote')
          assert.lengthOf(yield* notices(kernel, owner), 0, 'no notice for a login that never ran')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'is refused for a kind with no documented device flow',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel } = yield* kernelWithInbox
          yield* kernel.invoke(accountsAdd, { id: 'claude-1', kind: 'claude' })
          const refused = yield* Effect.exit(kernel.invoke(accountsSignIn, { account: 'claude-1', mode: 'device' }).pipe(remote(owner)))
          assert.isTrue(Exit.isFailure(refused))
          assert.include(JSON.stringify(refused), 'device')
          assert.lengthOf(yield* notices(kernel, owner), 0)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
