import { css } from '@notrecode/design/css'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Duration, Effect, Option, Queue, Schema } from 'effect'
import { PhonePinStatus } from '../contracts.ts'
import { isPhone } from '../device.ts'

/**
 * The page's half of the phone lock. The server decides (it refuses a locked phone's calls); this asks before the app
 * mounts, reports that a person still uses the phone, and covers the screen the moment the delay runs out, so what was
 * open is not left readable while the server is asked.
 */
export class PhoneLockFailed extends Schema.TaggedError<PhoneLockFailed>()('PhoneLockFailed', {
  message: Schema.String,
  hint: Schema.String,
  /** The HTTP status, 0 when the server did not answer. */
  status: Schema.Int,
}) {}

const Refusal = Schema.Struct({ error: Schema.String, hint: Schema.optionalKey(Schema.String) })
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(PhonePinStatus))
const reloadHint = 'Reload the page and try again.'

/** What a person typed, kept to its first digits. */
const digitsOf = (value: string, length: number): string => value.replace(/[^0-9]/gu, '').slice(0, length)

/** One same-origin step of the phone lock; the server's refusal keeps its own words. */
const phoneLockStep = Effect.fn('phone lock step')(function* (input: {
  readonly step: 'status' | 'save' | 'clear' | 'unlock' | 'activity'
  readonly token: string
  readonly body?: Schema.JsonObject | undefined
}) {
  const answered = yield* Effect.tryPromise({
    try: async signal => {
      const response = await fetch(`/web/pin/${input.step}`, {
        method: 'POST',
        // The last sign of use leaves as the phone goes to the background.
        keepalive: true,
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${input.token}` },
        body: JSON.stringify(input.body ?? {}),
      })
      return { ok: response.ok, status: response.status, text: await response.text() }
    },
    catch: cause =>
      new PhoneLockFailed({
        message: `could not reach this server: ${cause instanceof Error ? cause.message : 'the server did not answer'}`,
        hint: 'Check the connection, then try again.',
        status: 0,
      }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: '8 seconds',
      orElse: () =>
        Effect.fail(new PhoneLockFailed({ message: 'this server did not answer in time', hint: 'Check the connection, then try again.', status: 0 })),
    }),
  )
  if (!answered.ok) {
    const refusal = Option.getOrUndefined(decodeRefusal(answered.text))
    return yield* new PhoneLockFailed({
      message: refusal?.error ?? `the phone lock was refused (HTTP ${String(answered.status)})`,
      hint: refusal?.hint ?? reloadHint,
      status: answered.status,
    })
  }
  const status = decodeStatus(answered.text)
  if (Option.isNone(status))
    return yield* new PhoneLockFailed({ message: 'the server answered something this page cannot read', hint: reloadHint, status: answered.status })

  return status.value
})

/** Set while this origin's phone has a PIN: a start with no network then shows the lock instead of the app. Not a credential. */
const markKey = 'notrecode.phoneLock'
const remember = (status: PhonePinStatus): void => {
  if (status.phone && status.configured) globalThis.localStorage?.setItem(markKey, '1')
  else globalThis.localStorage?.removeItem(markKey)
}

/** A touch device whose user agent reads as a computer (an iPad, a phone's desktop mode): only the page can tell. */
const disguised = (): boolean =>
  !isPhone(navigator.userAgent) &&
  navigator.maxTouchPoints > 1 &&
  (navigator.userAgent.includes('Macintosh') || globalThis.matchMedia('(pointer: coarse) and (hover: none)').matches)

const askStatus = (token: string) =>
  phoneLockStep({ step: 'status', token, body: disguised() ? { touch: true } : {} }).pipe(Effect.tap(status => Effect.sync(() => remember(status))))

/** Whether this page runs on a device the lock covers. */
const locksHere = (): boolean => isPhone(navigator.userAgent) || disguised()

type BootLock = { readonly _tag: 'open' } | { readonly _tag: 'locked'; readonly error: string }

/**
 * Whether the lock stands before the app may mount. A phone that never had a PIN is not asked (`strict` aside: the server
 * refused its session, and a PIN set on a computer is one reason), so its start waits for nothing.
 */
const lockAtBoot = (input: { readonly token: string; readonly strict: boolean }): Effect.Effect<BootLock> => {
  const marked = globalThis.localStorage?.getItem(markKey) === '1'
  if (!marked && !input.strict && !disguised()) return Effect.succeed({ _tag: 'open' })
  return askStatus(input.token).pipe(
    Effect.map((status): BootLock => {
      if (!status.locked) return { _tag: 'open' }
      const minutes = Math.ceil(status.retryInMillis / 60_000)
      return { _tag: 'locked', error: minutes === 0 ? '' : `Too many wrong PINs. Try again in ${minutes === 1 ? '1 minute' : `${String(minutes)} minutes`}.` }
    }),
    // An ended session is the sign-in screen's to explain; a silent server leaves a phone with a PIN locked.
    Effect.catch(failure =>
      Effect.succeed<BootLock>(marked && failure.status === 0 ? { _tag: 'locked', error: `${failure.message}. ${failure.hint}` } : { _tag: 'open' }),
    ),
  )
}

/** Whether the server refused this page's session because the phone locked, rather than because it ended. */
const lockedNow = (token: string): Effect.Effect<boolean> => askStatus(token).pipe(Effect.match({ onSuccess: status => status.locked, onFailure: () => false }))

/** The page as the watch needs it: its clock, its last touch, the reasons to look now, and the cover. */
export interface PhoneLockPage {
  readonly now: () => number
  /** When a person last touched the page. */
  readonly lastUse: () => number
  /** The page was hidden or shown again, or the lock's settings changed. */
  readonly woken: Effect.Effect<unknown>
  /** Whether the lock's settings changed on this page since the last call. */
  readonly takeChanged: () => boolean
  readonly cover: (covered: boolean) => void
  /** Hands the page to the lock screen. */
  readonly locked: () => void
}

/** How often use is reported while there is some: the server's delay runs from the touch itself, not from the report. */
const reportMillis = 15_000
const maxIdleMillis = 60_000
const retryMillis = 5_000

/**
 * Follows the lock while the app is open. Past the delay it covers the page first and asks after: another tab of this
 * phone may have been used meanwhile, which only the server knows. It stays covered while the server is silent.
 */
export const watchPhoneLock = Effect.fn('phone lock watch')(function* (options: {
  readonly page: PhoneLockPage
  readonly status: Effect.Effect<PhonePinStatus, PhoneLockFailed>
  readonly report: (idleMillis: number) => Effect.Effect<PhonePinStatus, PhoneLockFailed>
}) {
  const { page } = options
  const pause = (millis: number) => Effect.raceFirst(Effect.sleep(Duration.millis(millis)), page.woken)
  let known: PhonePinStatus | undefined
  let locksAt = 0
  let reported = page.now()
  while (true) {
    if (known === undefined || known.locksInMillis === null) {
      const asked = yield* Effect.result(options.status)
      if (asked._tag === 'Failure') {
        if (asked.failure.status !== 0) return
        yield* pause(retryMillis)
        continue
      }
      known = asked.success
      if (known.locked) return page.locked()
      if (known.locksInMillis === null) {
        yield* page.woken
        continue
      }
      locksAt = page.now() + known.locksInMillis
    }
    const now = page.now()
    const use = page.lastUse()
    const end: number = Math.max(locksAt, use + known.afterMinutes * 60_000)
    if (now >= end) {
      page.cover(true)
      const asked = yield* Effect.result(options.status)
      if (asked._tag === 'Failure') {
        if (asked.failure.status !== 0) return page.locked()
        yield* pause(retryMillis)
        continue
      }
      known = asked.success
      if (known.locked) return page.locked()
      locksAt = page.now() + (known.locksInMillis ?? 0)
      if (known.locksInMillis === null || known.locksInMillis > retryMillis) page.cover(false)
      else yield* Effect.sleep(Duration.millis(known.locksInMillis))
      continue
    }
    if (use > reported) {
      const sent = yield* Effect.result(options.report(Math.min(maxIdleMillis, Math.max(0, now - use))))
      if (sent._tag === 'Success') {
        reported = use
        known = sent.success
        if (known.locked) {
          page.cover(true)
          return page.locked()
        }
        locksAt = page.now() + (known.locksInMillis ?? 0)
        if (known.locksInMillis === null) continue
      } else if (sent.failure.status !== 0) return
    }
    yield* pause(Math.max(0, Math.min(reportMillis, end - page.now())))
    // A changed delay (this phone's own Settings) is read before the next one is measured.
    if (page.takeChanged()) known = undefined
  }
})

const changedEvent = 'notrecode:phone-lock'
/** Settings › Phone lock changed the PIN or its delay on this page: the watch reads it again. */
const phoneLockChanged = (status: PhonePinStatus): void => {
  remember(status)
  globalThis.dispatchEvent(new Event(changedEvent))
}

const coverClass = css.class({ position: 'fixed', inset: 0, zIndex: 1000, backgroundColor: 'bg' })

/** This browser tab: any touch, key or scroll is use, and an opaque sheet hides everything while the lock is asked. */
const browserPage = Effect.gen(function* () {
  const woken = yield* Queue.sliding<void>(1)
  let last = WallClock.currentTimeMillis()
  let covered = false
  let changed = false
  const sheet = document.createElement('div')
  sheet.className = coverClass
  sheet.setAttribute('data-phone-lock-cover', '')
  const used = () => {
    // The touch that wakes a covered page is not use: only the PIN opens it.
    if (!covered) last = WallClock.currentTimeMillis()
  }
  const wake = () => void Queue.offerUnsafe(woken, undefined)
  const change = () => {
    changed = true
    wake()
  }
  const page: PhoneLockPage = {
    now: WallClock.currentTimeMillis,
    lastUse: () => last,
    woken: Queue.take(woken),
    takeChanged: () => {
      if (!changed) return false
      changed = false
      return true
    },
    cover: next => {
      covered = next
      if (next) document.body.append(sheet)
      else sheet.remove()
      for (const child of document.body.children) if (child !== sheet) child.toggleAttribute('inert', next)
    },
    locked: () => globalThis.location.reload(),
  }

  return { page, used, wake, change }
})

/** Follows the lock on this tab for as long as the app runs. */
const follow = Effect.fn('phone lock follow')(function* (token: string) {
  const { page, used, wake, change } = yield* browserPage
  const uses = ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const
  for (const name of uses) globalThis.addEventListener(name, used, { capture: true, passive: true })
  document.addEventListener('visibilitychange', wake)
  globalThis.addEventListener(changedEvent, change)
  yield* watchPhoneLock({
    page,
    status: askStatus(token),
    report: idleMillis => phoneLockStep({ step: 'activity', token, body: { idleMillis } }),
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const name of uses) globalThis.removeEventListener(name, used, { capture: true })
        document.removeEventListener('visibilitychange', wake)
        globalThis.removeEventListener(changedEvent, change)
      }),
    ),
  )
})

/** The phone lock as the page's boot, its PIN screen and Settings use it. */
export class PhoneLock {
  static readonly step = phoneLockStep
  static readonly digitsOf = digitsOf
  static readonly locksHere = locksHere
  static readonly atBoot = lockAtBoot
  static readonly lockedNow = lockedNow
  static readonly changed = phoneLockChanged
  static readonly follow = follow
}
