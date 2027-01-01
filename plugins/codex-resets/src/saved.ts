import { AutomaticResets, SavedResetCard } from '@notrecode/ai-accounts/panel-contracts'
import { defineOperation } from '@notrecode/kernel/operation'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { unconfirmed } from './notice.ts'
import { type Kept, type Look, ResetRule, type Wait } from './rule.ts'

const target = { account: Schema.NonEmptyString, identity: Schema.NonEmptyString, credit: Schema.NonEmptyString }
export const savedReset = defineOperation({
  id: 'codexResets.saved',
  kind: 'mutation',
  description:
    'Ask for one saved Codex reset, or read what became of it. Only a person can use one or cancel the request; a used reset cannot be given back. Runs only when the person asked.',
  input: Schema.Struct({ ...target, action: Schema.Literals(['request', 'status', 'use', 'cancel']) }),
  output: Schema.String,
  error: Schema.Never,
})
/** Using or cancelling a saved reset spends the account's plan: the person does it, never an agent, not even in full access. */
export const savedUseStep = {
  operation: 'codexResets.saved',
  step: 'use or cancel it in account Usage',
  undo: 'a used reset cannot be given back; a cancelled request can be asked for again',
  stays: 'money',
  guests: 'refused',
} as const
export const savedOptions = defineOperation({
  id: 'codexResets.available',
  kind: 'query',
  description: 'Read saved resets for a local Codex account, the one that expires first on top. If Codex gives no details, check /usage in Codex.',
  input: Schema.Struct({ account: Schema.NonEmptyString }),
  output: Schema.NullOr(SavedResetCard),
  error: Schema.Never,
})
/** Automatic use spends saved resets on the account's plan: a person sets it, never an agent, not even in full access. */
export const automaticStep = {
  operation: 'codexResets.automatic',
  step: 'change automatic use of saved resets in account Usage',
  undo: 'disable automatic use again in account Usage',
  stays: 'money',
  guests: 'refused',
} as const
export const automaticResets = defineOperation({
  id: 'codexResets.automatic',
  kind: 'mutation',
  personOnly: automaticStep,
  description:
    "Use this account's saved resets by itself while NOTREcode runs: when the week, or the account's own maximum, is used up and no free reset is near, or shortly before a reset expires, whatever the usage. Runs only when the person asked.",
  input: AutomaticResets,
  output: Schema.Boolean,
  error: Schema.Never,
})

const Window = Schema.Struct({
  usedPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  windowDurationMins: Schema.Int,
  resetsAt: Schema.Int,
})
const Limits = Schema.Struct({ limitId: Schema.Literal('codex'), primary: Schema.NullOr(Window), secondary: Schema.NullOr(Window) })
const Answer = Schema.Struct({
  accountId: Schema.NonEmptyString,
  // Read apart: usage in an unknown shape must not hide a reset that is about to expire.
  rateLimits: Schema.Unknown,
  rateLimitResetCredits: Schema.Struct({
    availableCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    credits: Schema.NullOr(
      Schema.Array(Schema.Struct({ id: Schema.NonEmptyString, status: Schema.String, resetType: Schema.String, expiresAt: Schema.NullOr(Schema.Int) })),
    ),
  }),
})
const Outcome = Schema.Struct({ outcome: Schema.Literals(['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']) })

type Target = Omit<typeof savedReset.input.Type, 'action'>
type Automatic = Kept & { account: string; identity: string; minutes: number; resets: string }
type Row = Target & { at: number; state: string }
/** What the account and the tracker say, read beside the session. */
export type Seen = Pick<Look, 'limit' | 'refusedUntil' | 'news'>
export type ResetSession = {
  read: Effect.Effect<unknown, unknown>
  consume: (params: { creditId: string; idempotencyKey: string }) => Effect.Effect<unknown, unknown>
}

const uncertain = 'unresolved'
/** A reading older than this decides nothing. */
const fresh = 30000
const cautions = {
  'usage unknown': "This week's usage is unknown. Use a saved one anyway?",
  'announcements unknown': 'Free resets could not be checked. Use a saved one anyway?',
  'reset announced': 'A free reset is announced. Use a saved one anyway?',
  'refill near': 'The week refills within 12 hours. Use a saved one anyway?',
} satisfies Record<Wait, string>
const Listed = Schema.fromJsonString(Schema.Array(Schema.Struct({ credit: Schema.String, expiresAt: Schema.NullOr(Schema.Int) })))
const outcomes = new Map([
  ['requested', 'Requested. A person decides in AI accounts, Usage.'],
  [uncertain, unconfirmed],
  ['reset', 'Reset used.'],
  ['nothingToReset', 'Codex had nothing to reset. The saved reset is still there.'],
  ['noCredit', 'Codex says this reset is no longer available.'],
  ['alreadyRedeemed', 'Codex says this reset was already used.'],
])

export const makeSaved = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS codex_saved (account TEXT NOT NULL,identity TEXT NOT NULL,credit TEXT NOT NULL,at INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(identity,credit))`

  yield* sql`CREATE INDEX IF NOT EXISTS codex_saved_state ON codex_saved(state)`

  yield* sql`CREATE TABLE IF NOT EXISTS codex_automatic (account TEXT PRIMARY KEY,identity TEXT NOT NULL,minutes INTEGER NOT NULL,at INTEGER,failures INTEGER NOT NULL DEFAULT 0,occasion TEXT,resets TEXT NOT NULL DEFAULT '[]')`
  // One row per sign-in whose used reset has not shown in its usage yet: until then a full week is the old one.
  yield* sql`CREATE TABLE IF NOT EXISTS codex_awaiting_drop (identity TEXT PRIMARY KEY)`

  // whole-table-read: Only opted-in accounts have a row, and each is checked every minute.
  const automatic = sql<Automatic>`SELECT account,identity,minutes,at,failures,occasion,resets FROM codex_automatic`
  // A claim younger than this can still be waiting for its answer.
  const unresolved = Effect.flatMap(Clock.currentTimeMillis, now => sql<Row>`SELECT * FROM codex_saved WHERE state=${uncertain} AND at<=${now - fresh}`)
  const configure = Effect.fn(function* (t: typeof AutomaticResets.Type, person: boolean) {
    if (!person) return false
    if (t.enabled)
      yield* sql`INSERT INTO codex_automatic(account,identity,minutes) VALUES (${t.account},${t.identity},${t.minutes}) ON CONFLICT(account) DO UPDATE SET identity=excluded.identity,minutes=excluded.minutes,at=NULL,failures=0,occasion=NULL,resets='[]'`
    else yield* sql`DELETE FROM codex_automatic WHERE account=${t.account}`

    return true
  })
  const status = Effect.fn(function* (t: Target) {
    const [row] = yield* sql<Row>`SELECT * FROM codex_saved WHERE account=${t.account} AND identity=${t.identity} AND credit=${t.credit}`

    return row ? (outcomes.get(row.state) ?? row.state) : 'No request for this account and reset.'
  })
  const request = Effect.fn(function* (t: Target) {
    yield* sql`INSERT OR IGNORE INTO codex_saved VALUES (${t.account},${t.identity},${t.credit},${yield* Clock.currentTimeMillis},'requested')`

    return yield* status(t)
  })
  const cancel = (t: Target) =>
    sql`DELETE FROM codex_saved WHERE account=${t.account} AND identity=${t.identity} AND state='requested'`.pipe(Effect.as('Request cancelled.'))

  const read = Effect.fn(function* (session: ResetSession) {
    const data = yield* Schema.decodeUnknownEffect(Answer)(yield* session.read)
    const now = yield* Clock.currentTimeMillis
    const limits = Option.getOrNull(Schema.decodeUnknownOption(Limits)(data.rateLimits))
    const weeks = [limits?.primary, limits?.secondary].filter(window => window?.windowDurationMins === 10080)
    const week = weeks.length === 1 && weeks[0] && weeks[0].resetsAt * 1000 > now ? weeks[0] : null
    const { availableCount, credits } = data.rateLimitResetCredits
    const valid = (credits ?? []).filter(
      credit => credit.status === 'available' && credit.resetType === 'codexRateLimits' && (credit.expiresAt === null || credit.expiresAt * 1000 > now),
    )
    const sound = valid.length <= availableCount && new Set(credits?.map(credit => credit.id)).size === (credits?.length ?? 0)
    const rows = yield* sql<Row>`SELECT * FROM codex_saved WHERE identity=${data.accountId}`
    const resets = (sound ? valid : []).map(credit => {
      const state = rows.find(row => row.credit === credit.id)?.state

      return {
        credit: credit.id,
        expiresAt: credit.expiresAt === null ? null : credit.expiresAt * 1000,
        state,
        tried: state !== undefined && state !== 'requested',
      }
    })

    return {
      identity: data.accountId,
      availableCount,
      week: week && { usedPercent: week.usedPercent, refillsAt: week.resetsAt * 1000 },
      resets: ResetRule.inOrder(resets),
    }
  })
  const card = Effect.fn(function* (account: string, session: ResetSession, news: Seen['news']) {
    const { identity, availableCount, resets, week } = yield* read(session)
    const wait = ResetRule.wait({ week, news, now: yield* Clock.currentTimeMillis })
    const [rule] = yield* sql<Pick<Automatic, 'minutes'>>`SELECT minutes FROM codex_automatic WHERE account=${account} AND identity=${identity}`

    // One Codex had nothing to do with is still there, and a person may try it again.
    const next = resets.find(reset => !reset.tried || reset.state === 'nothingToReset')

    return {
      identity,
      availableCount,
      next: next ? { credit: next.credit, expiresAt: next.expiresAt } : null,
      caution: wait && cautions[wait],
      requested: resets.some(reset => reset.state === 'requested'),
      unconfirmed: resets.some(reset => reset.state === uncertain) ? unconfirmed : null,
      automatic: !!rule,
      minutes: rule?.minutes ?? 5,
    }
  })

  /** The claim is written before Codex is asked, so a lost answer can never send the same reset twice. */
  const send = Effect.fn('codex-resets use')(function* (
    t: Target,
    session: ResetSession,
    until: number,
    claim: Effect.Effect<ReadonlyArray<unknown>, unknown>,
    first: boolean,
  ) {
    const claimed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) >= until) return yield* Effect.fail('too late')
          if (!(yield* claim).length) return yield* Effect.fail('taken')
          const marked = yield* sql`INSERT OR IGNORE INTO codex_awaiting_drop VALUES (${t.identity}) RETURNING identity`
          if (first && !marked.length) return yield* Effect.fail('already used')

          return true
        }),
      )
      .pipe(Effect.orElseSucceed(() => false))
    if (!claimed) return false
    const reply = yield* Schema.decodeUnknownEffect(Outcome)(yield* session.consume({ creditId: t.credit, idempotencyKey: t.credit }))
    yield* sql`UPDATE codex_saved SET state=${reply.outcome} WHERE identity=${t.identity} AND credit=${t.credit}`

    return reply.outcome === 'reset'
  })

  /** One look at an account whose switch is on: at most one reset is used. */
  const look = Effect.fn(function* (rule: Automatic, session: ResetSession, seen: Seen) {
    const start = yield* Clock.currentTimeMillis
    const reading = yield* read(session)
    const same = reading.identity === rule.identity
    const listed = JSON.stringify(same ? reading.resets.map(({ credit, expiresAt }) => ({ credit, expiresAt })) : [])
    yield* sql`UPDATE codex_automatic SET failures=0,resets=${listed} WHERE account=${rule.account} AND identity=${rule.identity}`
    if (!same) return { used: null, dropped: false }
    const dropped =
      ResetRule.dropped({ ...seen, week: reading.week }) &&
      (yield* sql`DELETE FROM codex_awaiting_drop WHERE identity=${rule.identity} RETURNING identity`).length > 0
    const awaiting = yield* sql`SELECT identity FROM codex_awaiting_drop WHERE identity=${rule.identity}`
    const now = yield* Clock.currentTimeMillis
    const { use, why } = ResetRule.decide({ ...seen, ...reading, now, minutes: rule.minutes, awaitingDrop: awaiting.length > 0 })
    if (!use || now < start || now - start >= fresh) return { used: null, dropped }
    // The switch is read again inside the claim: disabled in between, nothing is sent.
    const claim = sql`INSERT INTO codex_saved(account,identity,credit,at,state)
      SELECT account,identity,${use.credit},${now},${uncertain} FROM codex_automatic
      WHERE account=${rule.account} AND identity=${rule.identity} AND minutes=${rule.minutes}
      ON CONFLICT(identity,credit) DO UPDATE SET account=excluded.account,state=excluded.state,at=excluded.at
      WHERE codex_saved.state='requested' RETURNING credit`
    const done = yield* send({ ...rule, credit: use.credit }, session, Math.min(use.expiresAt ?? Infinity, start + fresh), claim, why === 'week')

    return { used: done && (why === 'week' || why === 'expiry') ? { why, left: reading.availableCount - 1 } : null, dropped }
  })

  /** The minute's check of an account whose switch is on: Codex is started only when the stored state gives a reason. */
  const check = Effect.fn('codex-resets check')(function* <E, R>(rule: Automatic, open: Effect.Effect<ResetSession, E, R>, held: Seen & Pick<Look, 'week'>) {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* sql<Row>`SELECT * FROM codex_saved WHERE identity=${rule.identity} AND state<>'requested'`
    const awaiting = yield* sql`SELECT identity FROM codex_awaiting_drop WHERE identity=${rule.identity}`
    const listed = Option.getOrElse(Schema.decodeUnknownOption(Listed)(rule.resets), () => [])
    const resets = listed.map(reset => ({ ...reset, tried: rows.some(row => row.credit === reset.credit) }))
    const stored = { ...held, now, minutes: rule.minutes, awaitingDrop: awaiting.length > 0, resets }
    if (!ResetRule.due(stored, rule)) return { used: null, dropped: false }
    // Counted as failed until the read is in: a start that hangs or dies backs off like any other.
    yield* sql`UPDATE codex_automatic SET at=${now},failures=failures+1,occasion=${ResetRule.occasion(stored)} WHERE account=${rule.account} AND identity=${rule.identity}`

    return yield* look(rule, yield* open, held)
  })

  /** A person's own press on the reset the card names. The caller has checked that it is a person. */
  const use = Effect.fn(function* (t: Target, session: ResetSession) {
    const start = yield* Clock.currentTimeMillis
    const reading = yield* read(session)
    const now = yield* Clock.currentTimeMillis
    const reset = reading.identity === t.identity ? reading.resets.find(item => item.credit === t.credit) : undefined
    if (!reset) return { left: null, answer: 'Not used: this reset is no longer listed. Check again.' }
    if (reading.resets.some(item => item.state === uncertain)) return { left: null, answer: unconfirmed }
    const claim = sql`INSERT INTO codex_saved VALUES (${t.account},${t.identity},${t.credit},${now},${uncertain})
      ON CONFLICT(identity,credit) DO UPDATE SET account=excluded.account,state=excluded.state,at=excluded.at
      WHERE codex_saved.state IN ('requested','nothingToReset') RETURNING credit`
    const done = yield* send(t, session, Math.min(reset.expiresAt ?? Infinity, start + fresh), claim, false)

    // The request is answered, whichever reset it named.
    yield* cancel(t)

    return { left: done ? reading.availableCount - 1 : null, answer: yield* status(t) }
  })

  return { automatic, cancel, card, check, configure, look, request, status, unresolved, use }
})
