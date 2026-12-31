import type { AccountView, Quota, QuotaWindow, Skipped } from './contracts.ts'
import { quotaResetLabel } from './quota-reset-label.ts'
import { PlanGuard } from './plan-guard.ts'
import { QuotaLanes } from './quota-lanes.ts'

/**
 * The decision a strict external lease needs and `accounts.select` alone cannot make: a strict turn has no ambient login
 * to fall back on, so the account must be signed in, and a refusal names the reset that makes an account ready again
 * instead of hiding it. Unknown is not absent (golden rule 19): a quota nobody could read — no reading, an old one, a
 * probe that timed out on a loaded machine — never refuses a turn on its own; only a known spent window or a provider's
 * own refusal does, and the CLI itself refuses a plan that is really spent. Accounts with proven headroom rank first.
 */

/** The windows a subscription plan bills against; a `model` allowance never decides the whole account. */
const planKinds: ReadonlySet<QuotaWindow['kind']> = new Set(['session', 'weekly', 'monthly'])

const planWindows = (quota: Quota) => quota.windows.filter(window => planKinds.has(window.kind))

/**
 * The moments that hold an account for `route` (the kind its CLI runs as): the reset of the window that spends that lane,
 * and the exhaustion routing already recorded from a CLI's own refusal. Only a future timestamp counts, so an exhausted
 * account that names no reset holds for no known time and yields no timer.
 */
const holds = (quota: Quota, now: number, route: string): ReadonlyArray<number> => {
  const blocked = QuotaLanes.blockFor({ quota, now, route })
  const spent = blocked === null || blocked.until === null ? [] : [blocked.until]
  const recorded = quota.exhausted && quota.exhaustedUntil !== null && quota.exhaustedUntil > now ? [quota.exhaustedUntil] : []
  return [...spent, ...recorded].filter(until => until > now)
}

/**
 * A reading taken before a plan window's reset describes the period that ended, not the new one: the headroom it shows
 * says nothing about now, so it is stale however recently it was read.
 */
const pastAReset = (quota: Quota, now: number) =>
  planWindows(quota).some(window => window.resetsAt !== null && window.resetsAt > quota.checkedAt && window.resetsAt <= now)

export interface StrictReading {
  readonly view: AccountView
  readonly now: number
  /** Past this, a quota reading no longer proves headroom (the plugin's `quotaTtlMs`). */
  readonly maximumReadingAgeMs?: number
  readonly quotaTtlMs: number
  /** How many points before a full window an account stops when its provider would bill it (`stopBeforeFullPercent`). */
  readonly stopBefore: number
  /** The model the turn runs on, null when nobody named one: its own full week is billed like the plan's. */
  readonly model: string | null
  /**
   * The Vibe login the turn was claimed to run (`agent-runtimes.auth`), when the caller named one: `oidc` admits only a
   * profile whose own status names that browser sign-in, `cli` keeps a profile key. Absent: every kind's own rules.
   */
  readonly vibeAuth?: 'oidc' | 'cli' | undefined
}

export type StrictAccount =
  /** `unknown`: no reading proves headroom or a spent plan, so the turn runs and the CLI's own answer decides. */
  | { readonly _tag: 'Eligible'; readonly id: string; readonly quota: 'known' | 'unreported' | 'unknown' }
  /** Otherwise eligible, but every plan window is spent: this account is ready again at `resetAt`. */
  | { readonly _tag: 'Held'; readonly id: string; readonly resetAt: number; readonly reason: string }
  /**
   * Its plan could have filled since the last reading, and its provider bills a full plan instead of refusing the turn:
   * the one unknown that does not run. A new reading decides.
   */
  | { readonly _tag: 'Unproven'; readonly id: string; readonly reason: string }
  | {
      readonly _tag: 'Ineligible'
      readonly skipped: Skipped
      /** The way out this account itself needs, when the reason has one a caller cannot infer (its sign-in does). */
      readonly hint?: string
    }

/**
 * Admit a profile no reading shows signed out or spent. A failed, missing or stale read is `unknown`, distinct
 * from a CLI that cannot report quota; a provider refusal still holds the account even with no plan windows.
 */
export const strictAccount = (reading: StrictReading): StrictAccount => {
  const { view, now } = reading
  const id = view.account.id
  const skip = (reason: string): StrictAccount => ({ _tag: 'Ineligible', skipped: { account: id, reason } })
  if (!view.account.enabled) return skip('disabled; enable it with accounts.enable')
  const auth = view.auth
  if (auth?.state === 'unauthenticated') return skip(`signed out: ${auth.detail}`)
  // An unread or unanswered sign-in runs in the account's own profile, where the CLI refuses a signed-out turn itself.
  // Vibe is the exception: a profile with no sign-in of its own falls back to the machine's keyring, another login.
  const signInUnknown = auth === null || auth.state !== 'authenticated'
  // A turn claimed for one login is only certified by a reading of that login: a key, or a method nobody named, is
  // evidence of a different sign-in, so OIDC never takes it (a dual-mode profile included).
  if ((reading.vibeAuth === 'oidc' || view.account.kind === 'vibe') && signInUnknown)
    return skip(auth === null ? 'no status reading yet; check it with accounts.status' : `sign-in unknown: ${auth.detail}`)
  if (reading.vibeAuth === 'oidc' && auth?.method !== 'vibe-oidc')
    return {
      _tag: 'Ineligible',
      skipped: { account: id, reason: `signed in with ${auth?.method ?? 'a sign-in nobody named'}, and this turn runs Vibe's OIDC sign-in` },
      hint: `Sign ${id} in with browser sign-in (\`notre accounts sign-in ${id}\`, or \`VIBE_CLI_OIDC_ENABLED=1 vibe --setup\` on its account's machine), then read it again with accounts.refresh: an API-key account is not proof of the subscription sign-in this turn needs.`,
    }
  const quota = view.quota
  const unknown: StrictAccount = { _tag: 'Eligible', id, quota: 'unknown' }
  const guard = PlanGuard.verdict({
    account: view.account,
    quota,
    now,
    maximumReadingAgeMs: reading.maximumReadingAgeMs,
    stopBefore: reading.stopBefore,
    model: reading.model,
  })
  if (guard._tag === 'unknown') return { _tag: 'Unproven', id, reason: PlanGuard.reason(guard, now) }
  if (quota === null) return unknown
  // The lane this lease would spend: a CLI kind, whose plan windows name none (so they hold the whole account), or an
  // API key's own provider lane.
  const route = QuotaLanes.routeOf({ kind: view.account.kind, provider: view.account.provider })
  const held = holds(quota, now, route)
  if (held.length > 0) {
    const resetAt = Math.max(...held)
    return {
      _tag: 'Held',
      id,
      resetAt,
      reason: `quota exhausted until ${quotaResetLabel(view.account.kind, resetAt)}${quota.reason === null ? '' : ` (${quota.reason})`}`,
    }
  }
  if (guard._tag === 'maximum' || guard._tag === 'full' || guard._tag === 'billed') {
    const reason = PlanGuard.reason(guard, now)
    return guard.until === null ? skip(reason) : { _tag: 'Held', id, resetAt: guard.until, reason }
  }
  if (guard._tag === 'old') return { _tag: 'Unproven', id, reason: PlanGuard.reason(guard, now) }
  // A reading from before a reset, or past its TTL, says nothing about now: the spend it shows is unknown, not proven.
  if (quota.state === 'unknown' || pastAReset(quota, now) || now - quota.checkedAt >= reading.quotaTtlMs) return unknown
  if (quota.exhausted) return skip(quota.reason ?? 'quota exhausted and no reset is known; wait for a reset or add another account')
  if (quota.state === 'known' && quota.remainingPercent === null) return unknown
  if (QuotaLanes.blockFor({ quota, now, route }) !== null) return skip(quota.reason ?? 'no plan headroom left')
  return signInUnknown ? unknown : { _tag: 'Eligible', id, quota: quota.state }
}

export interface StrictVerdict {
  /**
   * The ids routing may pick from, in the store's own order; every other candidate is excluded from the ranking. Accounts
   * whose headroom a reading proves come first: an `unknown` one is picked only when no proven one is left.
   */
  readonly eligible: ReadonlyArray<string>
  /** Whether one of them has room by a current reading of its own; false where the eligible ones are only not known to be spent. */
  readonly proven: boolean
  /** Every account that is not eligible, with the reason a refusal lists. */
  readonly skipped: ReadonlyArray<Skipped>
  /** The accounts a new reading could make eligible (`Unproven`); they are listed in `skipped` too. */
  readonly unproven: ReadonlyArray<string>
  /**
   * The earliest moment an otherwise eligible account is ready again, or null while none is a confirmed finite quota
   * hold. Several spent accounts answer the soonest one; within one account the latest of its own blockers wins.
   */
  readonly resetAt: number | null
  /** The way out the first skipped account itself needs, when its reason has one (its sign-in, not its quota). */
  readonly hint: string | null
}

/** The strict verdict over every candidate of one kind on one host. */
export const strictQuota = (readings: ReadonlyArray<StrictReading>): StrictVerdict => {
  const states = readings.map(strictAccount)
  const holds = states.flatMap(state => (state._tag === 'Held' ? [state.resetAt] : []))
  const proven = states.flatMap(state => (state._tag === 'Eligible' && state.quota !== 'unknown' ? [state.id] : []))
  return {
    eligible: proven.length > 0 ? proven : states.flatMap(state => (state._tag === 'Eligible' ? [state.id] : [])),
    proven: states.some(state => state._tag === 'Eligible' && state.quota === 'known'),
    skipped: states.flatMap(state =>
      state._tag === 'Ineligible' ? [state.skipped] : state._tag === 'Held' || state._tag === 'Unproven' ? [{ account: state.id, reason: state.reason }] : [],
    ),
    unproven: states.flatMap(state => (state._tag === 'Unproven' ? [state.id] : [])),
    resetAt: holds.length === 0 ? null : Math.min(...holds),
    hint: states.flatMap(state => (state._tag === 'Ineligible' && state.hint !== undefined ? [state.hint] : []))[0] ?? null,
  }
}
