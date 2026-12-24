import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'

/**
 * The one notice a relayed device login raises, on the machine that asked for it: a person has to read a page and approve
 * a code, and this says so where the owner already reads their attention. Nothing else about the login travels with it.
 *
 * What it may not carry is the point of the module: no device code, no provider page, no browser prompt, no participation
 * identity, no stdout and no approval control. The payload is the receipt and the account, the body is the receipt and the
 * command to run on the machine that is waiting, and a receiver that renders it renders exactly that.
 */

/** The producer identity this notice is published under; a receiver accepts this kind from this owner only. */
const deviceLoginProducer: Participant = { id: 'ai-accounts', kind: 'service' }

/**
 * One login is waiting for its owner: which plan receipt it belongs to, which account is signing in and where. A device
 * code is eight characters a person reads off a screen and enters in a browser — it is never a notification field, and a
 * push notification shows this text and nothing more.
 */
export const deviceLoginWaitingKind = NotificationKinds.define({
  id: 'accounts.device-login-waiting',
  title: 'An account sign-in waits for you',
  version: 1,
  producer: 'ai-accounts',
  severity: 'blocking',
  payload: Schema.Struct({
    receipt: Schema.String.check(Schema.isMaxLength(40)),
    account: Schema.String.check(Schema.isMaxLength(64)),
    provider: Schema.String.check(Schema.isMaxLength(40)),
  }),
})

/**
 * The kind the center accepts from this producer, declared on the `ai-accounts` entry (M62): before, nothing registered
 * it, so a relayed login's notice was refused and Notification rules could not name it.
 */
export const deviceLoginNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: deviceLoginWaitingKind, owner: { ...deviceLoginProducer, installation: null } },
]

/** One login is one notice: a repeated start updates its row instead of stacking another. */
const waitingDedupeKey = (receipt: string): string => `accounts.device-login-waiting:${receipt}`.slice(0, 400)

/** What one waiting login says to its owner, and who that is. */
export interface DeviceLoginWaitingNotice {
  /** The recipient participant id: the person who asked for the login, addressed as every notice addresses them. */
  readonly participant: string
  readonly receipt: string
  readonly account: string
  readonly provider: string
  /**
   * Where the login runs, in the reader's words: `on another machine` for a relayed one (the default), `on the machine
   * that serves this installation` for a device sign-in asked for through `accounts.login`.
   */
  readonly where?: string
  /** The command that reads the page and the code again; by default the login command run on the waiting machine. */
  readonly command?: string
}

/**
 * The copyable step, in the owner's words: the command runs on the machine that is waiting and is the only place the page
 * and the code can be read. The receipt names which login it is, so two of them are never confused.
 */
const ownerCommand = (notice: Pick<DeviceLoginWaitingNotice, 'account' | 'command'>): string => notice.command ?? `notre accounts login ${notice.account}`

/** The producer identity a notice or its close is published under, whatever call raised it. */
const asProducer =
  (correlation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({ participant: deviceLoginProducer, scope: {}, correlationId: correlation.slice(0, 200) }),
      Effect.provideService(CallerGrant, undefined),
    )

/**
 * One neutral event, published as the ai-accounts producer: a center stores it if one is loaded, and nothing happens when
 * it is not, so this never depends on the inbox. The subject names the account, so a surface can open it by id.
 */
export const notifyDeviceLoginWaiting = Effect.fn('accounts device login notify')(function* (notice: DeviceLoginWaitingNotice) {
  const dedupeKey = waitingDedupeKey(notice.receipt)
  const command = ownerCommand(notice)
  return yield* NotificationKinds.publish({
    kind: deviceLoginWaitingKind,
    payload: { receipt: notice.receipt, account: notice.account, provider: notice.provider },
    audience: { _tag: 'Participant', participant: notice.participant },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject: { kind: 'account', id: notice.account },
    title: `A ${notice.provider} sign-in is waiting for you`,
    body:
      notice.where === undefined
        ? `Account ${notice.account} is signing in on another machine with the ${notice.provider} CLI, and its one-time code waits for your approval. Receipt ${notice.receipt}. Run \`${command}\` on that machine to read the page and the code: they are shown there and nowhere else.`
        : `Account ${notice.account} is signing in ${notice.where} with the ${notice.provider} CLI, and its one-time code waits for your approval. Receipt ${notice.receipt}. Run \`${command}\` to read the page and the code again: this notification never carries them.`,
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(asProducer(`device-login-waiting:${notice.receipt}`))
})

/**
 * Closes one login's notice once it stopped waiting, as the producer that raised it: `resolved` when the account signed
 * in, `expired` when it did not (declined, timed out, cancelled), so the row stops asking for a code nobody can enter.
 */
export const resolveDeviceLoginWaiting = Effect.fn('accounts device login resolve')(function* (input: {
  readonly receipt: string
  readonly signedIn: boolean
}) {
  return yield* NotificationKinds.resolve({
    kind: deviceLoginWaitingKind,
    dedupeKey: waitingDedupeKey(input.receipt),
    resolution: input.signedIn ? 'resolved' : 'expired',
    resolvedAt: yield* Clock.currentTimeMillis,
  }).pipe(asProducer(`device-login-waiting:${input.receipt}`))
})
