import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { NotificationKinds, type ProducedNotificationKind } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'
import { AccountNames } from './account-names.ts'
import { type Account, noLocalProfile } from './contracts.ts'
import type { AccountState, Store } from './store.ts'

/**
 * The notice that says a CLI sign-in is about to end, and the one that says it has ended: one row per account, updated in
 * place, closed once the account is signed in again. It reads what the last status checks stored and starts no CLI.
 */

/** The producer identity this notice is published under; a receiver accepts this kind from this owner only. */
const signInEndProducer: Participant = { id: 'ai-accounts', kind: 'service' }

const day = 86_400_000
/** A week ahead leaves a weekend to sign in; the second one comes the day before the sign-in may start to fail. */
const firstNotice = 7 * day
const secondNotice = 4 * day
/** A CLI may end a sign-in up to this long before the date it names, so the text names a span and never one moment. */
const earlyEnd = 3 * day
/** An account no turn used for this long gets the second notice and the ended one only. */
const idleAfter = 14 * day

export const signInEndKind = NotificationKinds.define({
  id: 'accounts.sign-in-ends',
  title: 'An account sign-in ends soon, or has ended',
  look: { icon: 'key', label: 'Sign-in' },
  version: 1,
  producer: 'ai-accounts',
  severity: 'info',
  settingsLabel: 'Sign in…',
  payload: Schema.Struct({
    account: Schema.String.check(Schema.isMaxLength(64)),
    step: Schema.Literals(['first', 'second', 'ended']),
  }),
})

/** The kind the center accepts from this producer, declared on the `ai-accounts` entry. */
export const signInEndNotificationKinds: ReadonlyArray<ProducedNotificationKind> = [
  { kind: signInEndKind, owner: { ...signInEndProducer, installation: null } },
]

type SignInNotice =
  | { readonly step: 'first' | 'second'; readonly endsAt: number }
  | { readonly step: 'ended'; readonly lastUsedAt: number }
  /** Signed in with no near end: an open notice closes. */
  | { readonly step: 'clear' }
  /** Nothing the stored reading proves: an open notice stays as it is. */
  | { readonly step: 'unproven' }

/** What one account's stored reading asks for now. A check that failed proves nothing, so it neither raises nor closes. */
export const signInNoticeOf = (account: Account, state: AccountState | undefined, now: number): SignInNotice => {
  if (!account.enabled) return { step: 'clear' }
  const auth = state?.auth
  if (account.kind === 'api' || account.secret !== null || auth === null || auth === undefined) return { step: 'unproven' }
  const lastUsedAt = state?.lastUsedAt ?? null
  if (auth.state === 'unauthenticated')
    // An account no turn ever used was never signed in as far as anyone noticed: its card says so, no notice does.
    return lastUsedAt === null || auth.method === noLocalProfile ? { step: 'unproven' } : { step: 'ended', lastUsedAt }
  if (auth.state !== 'authenticated' || auth.signInEndsAt === undefined) return { step: 'unproven' }
  const endsAt = auth.signInEndsAt
  if (endsAt === null || now < endsAt - firstNotice) return { step: 'clear' }
  // A date that passed with no check since is still the second notice: the same event, so it never says it twice.
  if (now >= endsAt - secondNotice) return { step: 'second', endsAt }
  return lastUsedAt === null || now - lastUsedAt > idleAfter ? { step: 'clear' } : { step: 'first', endsAt }
}

const format = (timeZone: string, options: Intl.DateTimeFormatOptions) => {
  const written = new Intl.DateTimeFormat('en-GB', { ...options, timeZone })
  return (at: number) => written.format(at).replace(',', '')
}

/**
 * The notice's words. The bell's list shows about the first 25 letters of the title and 35 of the body, so the title opens
 * with the step, or with the account that stopped, and the body with the date, or with what the stop means.
 */
const wordsOf = (options: {
  readonly account: Account
  readonly notice: Extract<SignInNotice, { readonly step: 'first' | 'second' | 'ended' }>
  readonly now: number
  readonly timeZone: string
  readonly othersCanWork: boolean
}) => {
  const { account, notice, now } = options
  const name = account.displayName
  if (notice.step === 'ended') {
    const provider = AccountNames.provider(account)
    const others = options.othersCanWork ? `Your other ${provider} accounts take its work until then.` : `No other ${provider} account can take its work now.`
    return { title: `${name} is signed out`, body: `It does no work until you sign in again in Settings › Accounts. ${others}` }
  }
  const dayOf = format(options.timeZone, { weekday: 'long', day: 'numeric', month: 'long' })
  const shortDayOf = format(options.timeZone, { weekday: 'short', day: 'numeric', month: 'short' })
  const timeOf = format(options.timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const latest = `${shortDayOf(notice.endsAt)}, ${timeOf(notice.endsAt)}`
  const earliest = notice.endsAt - earlyEnd
  const step = 'Sign in again in Settings › Accounts.'
  if (now >= notice.endsAt) return { title: `Sign in to ${name} again`, body: `Sign-in was due to end on ${latest}. ${step}` }
  const from = now >= earliest ? 'any time now' : `from ${shortDayOf(earliest)}`
  return {
    title: notice.step === 'first' ? `Sign in to ${name} again before ${dayOf(earliest)}` : `Sign in to ${name} again`,
    body: `Sign-in ends by ${latest}, and may end ${from}. ${step}`,
  }
}

const asProducer =
  (account: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withInvocation({ participant: signInEndProducer, scope: {}, correlationId: `sign-in-end:${account}` }),
      Effect.provideService(CallerGrant, undefined),
    )

const dedupeKeyOf = (account: string) => `accounts.sign-in-ends:${account}`

/**
 * One look at every account. `closed` holds the accounts whose notice this process already closed, so a signed-in account
 * costs one write per start and none after.
 */
export const signInEndNotices = (options: { readonly store: Pick<Store, 'list' | 'states'>; readonly timeZone: string }) => {
  const closed = new Set<string>()
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const accounts = (yield* options.store.list({})).map(stored => stored.account)
    const states = yield* options.store.states(accounts.map(account => account.id))
    const canWork = (account: Account) => {
      const state = states.get(account.id)
      return account.enabled && state?.auth?.state === 'authenticated' && (state.exhaustedUntil === null || state.exhaustedUntil <= now)
    }
    const look = Effect.fnUntraced(function* (account: Account) {
      const notice = signInNoticeOf(account, states.get(account.id), now)
      if (notice.step === 'unproven') return
      const dedupeKey = dedupeKeyOf(account.id)
      if (notice.step === 'clear') {
        if (closed.has(account.id)) return
        yield* NotificationKinds.resolve({ kind: signInEndKind, dedupeKey, resolution: 'resolved', resolvedAt: now }).pipe(asProducer(account.id))
        closed.add(account.id)
        return
      }
      closed.delete(account.id)
      const othersCanWork = accounts.some(other => other.id !== account.id && other.kind === account.kind && canWork(other))
      const receipt = yield* NotificationKinds.publish({
        kind: signInEndKind,
        payload: { account: account.id, step: notice.step },
        audience: { _tag: 'Owner' },
        // One event per step of one sign-in: every later look repeats it, and the center drops the repeat.
        eventId: `${account.id}:${notice.step}:${notice.step === 'ended' ? notice.lastUsedAt : notice.endsAt}`,
        dedupeKey,
        subject: { kind: 'account', id: account.id, label: account.displayName },
        ...wordsOf({ account, notice, now, timeZone: options.timeZone, othersCanWork }),
        url: '/?settings=plugin:ai-accounts.accounts',
        occurredAt: now,
        urgency: notice.step === 'ended' ? 'danger' : 'warning',
      }).pipe(asProducer(account.id))
      if (receipt._tag === 'Failed')
        yield* Effect.logWarning('a sign-in end notice was not stored; the next look retries', { account: account.id, reason: receipt.message })
    })
    // An account that stopped is told last, so its row is the newest: it comes before the ones that still work.
    const stopped = (account: Account) => signInNoticeOf(account, states.get(account.id), now).step === 'ended'
    yield* Effect.forEach([...accounts.filter(account => !stopped(account)), ...accounts.filter(stopped)], look, { discard: true })
  }).pipe(Effect.catchCause(cause => Effect.logWarning('the look at sign-in ends failed; the next one retries', { cause })))
}
