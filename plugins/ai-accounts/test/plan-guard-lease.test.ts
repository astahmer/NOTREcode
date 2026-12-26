import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount, agentExternalPlanCheck, agentExternalRoom } from '@notrecode/agent-runtime-contracts/accounts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import { accountsAdd, accountsList, accountsMarkRefused, accountsObserveRateLimits, type Identity, type ObservedWindow, type Quota } from '../src/contracts.ts'
import { accountsUpdate } from '../src/panel-contracts.ts'
import { PlanGuard } from '../src/plan-guard.ts'
import { accountsKernel, recordingTracer, withStore } from './harness.ts'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** A login whose provider bills beyond the plan once a window is full, as a quota read recorded it. */
const reading = (input: {
  readonly account: string
  readonly now: number
  readonly session: number
  readonly weekly?: number
  /** Whether the provider bills past the plan: null when the reading did not say. */
  readonly bills?: boolean | null
  /** How much of one model's own week is used. */
  readonly fable?: number
  /** What the provider says it billed beyond the plan this month. */
  readonly billed?: number
}): Quota => ({
  account: input.account,
  state: 'known',
  windows: [
    { id: 'five_hour', label: 'Session', kind: 'session', usedPercent: input.session, resetsAt: input.now + 4 * hour, windowMinutes: 300 },
    { id: 'seven_day', label: 'Weekly', kind: 'weekly', usedPercent: input.weekly ?? 10, resetsAt: input.now + 5 * day, windowMinutes: 10_080 },
    ...(input.fable === undefined
      ? []
      : [
          {
            id: 'model:fable',
            label: 'Weekly · Fable',
            kind: 'model' as const,
            usedPercent: input.fable,
            resetsAt: input.now + 3 * day,
            windowMinutes: 10_080,
          },
        ]),
  ],
  extraUsage: input.bills === null ? null : { enabled: input.bills ?? true, usedPercent: 10, used: input.billed ?? 20, monthlyLimit: 200, currency: 'EUR' },
  exhausted: false,
  exhaustedUntil: null,
  remainingPercent: 100 - Math.max(input.session, input.weekly ?? 10),
  reason: null,
  checkedAt: input.now,
})

const record = (database: string, quota: Quota, identity?: Identity) =>
  withStore(database, store =>
    Effect.gen(function* () {
      yield* store.saveQuota(quota)
      yield* store.saveAuth({
        account: quota.account,
        state: 'authenticated',
        method: 'claude.ai',
        detail: 'signed in',
        checkedAt: quota.checkedAt,
        ...(identity === undefined ? {} : { identity }),
      })
    }),
  )

const request = { agent: 'claude-code', threadId: 't1', exclude: [] }
const strict = { ...request, strictQuota: true } as const
const quotaOf = (kernel: KernelShape, id: string) =>
  Effect.map(kernel.invoke(accountsList, {}), views => views.find(view => view.account.id === id)?.quota ?? null)
const reread = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  spans.filter(span => span.name === 'accounts refresh account').map(span => String(span.attributes.get('account.id')))

describe('a login that would bill extra usage nobody allowed', () => {
  it.effect('stops just before a window is full, at a turn start of either kind, and names the reset', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 98.5 }))
      const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, strict))
      assert(refused._tag === 'ExternalAccountUnavailable')
      assert.strictEqual(refused.resetAt, now + 4 * hour, 'the turn waits for the window that is nearly full')
      assert.match(refused.message, /extra usage is off/)
      const plain = yield* Effect.flip(kernel.invoke(agentExternalAccount, request))
      assert(plain._tag === 'ExternalAccountUnavailable')
      assert.match(plain.message, /extra usage is off/)
    }),
  )

  // Lead 2026-12-24: the queue says that Send now waits as well, and only when the readings prove it.
  it.effect('says until when a turn sent now would wait while no account has room, and nothing once one has or nobody knows', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const { spans, tracer } = recordingTracer()
      const now = yield* Clock.currentTimeMillis
      const room = (requiredAccount?: string) =>
        kernel
          .invoke(agentExternalRoom, { agent: 'claude-code', threadId: 't1', model: null, ...(requiredAccount === undefined ? {} : { requiredAccount }) })
          .pipe(
            Effect.map(answer => answer.waitsUntil),
            Effect.provideService(Tracer.Tracer, tracer),
          )
      const proven = () => Effect.map(kernel.invoke(agentExternalRoom, { agent: 'claude-code', threadId: 't1', model: null }), answer => answer.proven)
      assert.isNull(yield* room(), 'no account: nothing to wait for')
      assert.isFalse(yield* proven())
      yield* kernel.invoke(accountsAdd, { id: 'cc-one', kind: 'claude' })
      assert.isNull(yield* room(), 'an account nobody read proves nothing')
      assert.isFalse(yield* proven(), 'work is moved only to an account that is known to have room')
      yield* record(database, reading({ account: 'cc-one', now, session: 100 }))
      assert.strictEqual(yield* room(), now + 4 * hour, 'the only account is full')
      yield* kernel.invoke(accountsAdd, { id: 'cc-two', kind: 'claude' })
      yield* record(database, reading({ account: 'cc-two', now, session: 20 }))
      assert.isNull(yield* room(), 'another account has room')
      assert.isTrue(yield* proven(), 'by its own reading')
      assert.strictEqual(yield* room('cc-one'), now + 4 * hour, 'the thread runs as the full one only')
      yield* record(database, reading({ account: 'cc-two', now, session: 20, weekly: 100 }))
      assert.strictEqual(yield* room(), now + 4 * hour, 'both are full: the earlier refill')
      assert.strictEqual(yield* room('cc-two'), now + 5 * day)
      assert.deepStrictEqual(reread(spans), [], 'it reads no quota')
    }),
  )

  it.effect('keeps running to the last percent when the provider bills nothing, does not say, or extra usage is allowed', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      for (const [id, bills] of [
        ['cc-plain', false],
        ['cc-silent', null],
        ['cc-allowed', true],
      ] as const) {
        yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
        yield* record(database, reading({ account: id, now, session: 98.5, bills }))
      }
      yield* kernel.invoke(accountsUpdate, { account: 'cc-allowed', allowExtraUsage: true })
      for (const requiredAccount of ['cc-plain', 'cc-silent', 'cc-allowed'])
        assert.strictEqual((yield* kernel.invoke(agentExternalAccount, { ...strict, requiredAccount })).account, requiredAccount)
    }),
  )

  it.effect('is read again before a turn when its reading is too old to prove a window is not full, and refused when nobody can read it', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      yield* record(database, reading({ account: 'cc-billed', now: yield* Clock.currentTimeMillis, session: 60 }))
      const soon = yield* kernel.invoke(agentExternalAccount, strict)
      assert.strictEqual(soon.account, 'cc-billed', '60 % just read leaves room')

      // 45 minutes at the fastest growth measured would fill the window.
      yield* TestClock.adjust(45 * minute)
      for (const asked of [strict, { ...request, threadId: 't2' }]) {
        const { spans, tracer } = recordingTracer()
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, asked)).pipe(Effect.provideService(Tracer.Tracer, tracer))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.isUndefined(refused.resetAt, 'no reading says the plan is spent, so there is no reset to wait for')
        assert.match(refused.message, /last read 45 min ago/)
        assert.deepStrictEqual(reread(spans), ['cc-billed'], 'one read, before the refusal')
      }

      // Another account that is proven takes the turn, with no read on its path.
      yield* kernel.invoke(accountsAdd, { id: 'cc-other', kind: 'claude', priority: 5 })
      yield* record(database, reading({ account: 'cc-other', now: yield* Clock.currentTimeMillis, session: 20 }))
      const { spans, tracer } = recordingTracer()
      const lease = yield* kernel.invoke(agentExternalAccount, strict).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.strictEqual(lease.account, 'cc-other')
      assert.deepStrictEqual(reread(spans), [])
    }),
  )

  // Lead 2026-12-26: a slow week above 80 % used to count as proven for up to an hour.
  it.effect('starts no turn on a reading older than 15 minutes that stood above 80 %, also for a slow window', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      for (const [id, weekly] of [
        ['cc-above', 81],
        ['cc-at', 80],
      ] as const) {
        yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
        yield* record(database, reading({ account: id, now, session: 10, weekly }))
      }
      const lease = (requiredAccount: string) => kernel.invoke(agentExternalAccount, { ...strict, requiredAccount })
      yield* TestClock.adjust(14 * minute)
      assert.strictEqual((yield* lease('cc-above')).account, 'cc-above', '14 minutes old still proves room')
      yield* TestClock.adjust(2 * minute)
      const refused = yield* Effect.flip(lease('cc-above'))
      assert.match(refused.message, /16 min ago/)
      assert.strictEqual((yield* lease('cc-at')).account, 'cc-at', 'at 80 % the growth of the window alone decides')
    }),
  )

  it.effect('counts a window that reset since the reading from zero, not from what it showed', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      yield* record(database, reading({ account: 'cc-billed', now: yield* Clock.currentTimeMillis, session: 97 }))
      yield* TestClock.adjust(4 * hour + 10 * minute)
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, strict)).account, 'cc-billed')
    }),
  )

  it.effect('allowing extra usage lifts the stop at once', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 40 }))
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-billed',
        windows: [{ id: 'five_hour', usedPercent: 99, resetsAt: now + 4 * hour, status: 'warning' }],
      })
      assert.isTrue((yield* quotaOf(kernel, 'cc-billed'))?.exhausted, 'every surface says it is spent')
      yield* kernel.invoke(accountsUpdate, { account: 'cc-billed', allowExtraUsage: true })
      assert.isFalse((yield* quotaOf(kernel, 'cc-billed'))?.exhausted)
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, strict)).account, 'cc-billed')
    }),
  )
})

describe('a full week of one model, on a login that would bill it', () => {
  const setup = Effect.gen(function* () {
    const { kernel, database } = yield* accountsKernel()
    yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
    const now = yield* Clock.currentTimeMillis
    yield* record(database, reading({ account: 'cc-billed', now, session: 10, fable: 100 }))

    return { kernel, database, now }
  })

  it.effect('refuses a turn on that model, or on a model nobody named, and names the week', () =>
    Effect.gen(function* () {
      const { kernel, now } = yield* setup
      for (const asked of [
        { ...strict, model: 'claude-fable-5-2' },
        { ...strict, model: 'fable' },
        { ...strict, model: 'fable', requiredAccount: 'cc-billed' },
        strict,
        { ...strict, model: 'default' },
      ]) {
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, asked))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.strictEqual(refused.resetAt, now + 3 * day)
        assert.match(refused.message, /Weekly · Fable/)
      }
      const plain = yield* Effect.flip(kernel.invoke(agentExternalAccount, { ...request, model: 'fable' }))
      assert(plain._tag === 'ExternalAccountUnavailable')
      assert.match(plain.message, /Weekly · Fable/)
    }),
  )

  it.effect('leaves the account to every other model, and says so nowhere as a spent account', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      for (const asked of [strict, request])
        assert.strictEqual((yield* kernel.invoke(agentExternalAccount, { ...asked, model: 'claude-opus-5-6' })).account, 'cc-billed')
      assert.isFalse((yield* quotaOf(kernel, 'cc-billed'))?.exhausted)
    }),
  )

  it.effect('stops a running turn on that model only', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const on = (model: string | null) =>
        Effect.map(kernel.invoke(agentExternalPlanCheck, { agent: 'claude-code', threadId: 't1', account: 'cc-billed', model }), ({ stop }) => stop)
      assert.include((yield* on('claude-fable-5-2'))?.message, 'stopped on account cc-billed')
      assert.isNull(yield* on('claude-opus-5-6'))
    }),
  )

  it.effect('runs on that model when extra usage is allowed', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      yield* kernel.invoke(accountsUpdate, { account: 'cc-billed', allowExtraUsage: true })
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, { ...strict, model: 'fable' })).account, 'cc-billed')
    }),
  )
})

describe('what a running turn reports about its windows', () => {
  const observe = (kernel: KernelShape, window: ObservedWindow) => kernel.invoke(accountsObserveRateLimits, { account: 'cc-billed', windows: [window] })

  it.effect('a late event never lowers a fuller reading of the same period, nor passes for a fresh one', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 97 }))
      yield* TestClock.adjust(minute)
      const session = Effect.map(quotaOf(kernel, 'cc-billed'), quota => quota?.windows.find(window => window.id === 'five_hour'))
      yield* observe(kernel, { id: 'five_hour', usedPercent: 40, resetsAt: now + 4 * hour + 1_000, status: 'allowed' })
      assert.strictEqual((yield* session)?.usedPercent, 97)
      // An event of the period before, and one of a period already over.
      yield* observe(kernel, { id: 'five_hour', usedPercent: 12, resetsAt: now + 1 * hour, status: 'allowed' })
      yield* observe(kernel, { id: 'five_hour', usedPercent: 12, resetsAt: now + 1_000, status: 'allowed' })
      assert.deepInclude(yield* session, { usedPercent: 97, resetsAt: now + 4 * hour + 1_000 })
      // A full report counts at once, also when the provider moved the reset closer.
      yield* observe(kernel, { id: 'five_hour', usedPercent: 100, resetsAt: now + 2 * hour, status: 'rejected' })
      assert.deepInclude(yield* session, { usedPercent: 100, resetsAt: now + 2 * hour })
      // The next period starts again from its own number.
      yield* observe(kernel, { id: 'five_hour', usedPercent: 3, resetsAt: now + 9 * hour, status: 'allowed' })
      assert.strictEqual((yield* session)?.usedPercent, 3)
    }),
  )

  it.effect('events that name only the session leave the week as old as its last read', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 5, weekly: 92 }))
      yield* TestClock.adjust(50 * minute)
      yield* observe(kernel, { id: 'five_hour', usedPercent: 9, resetsAt: now + 4 * hour, status: 'allowed' })
      const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, strict))
      assert(refused._tag === 'ExternalAccountUnavailable')
      assert.match(refused.message, /Weekly/)
    }),
  )

  it.effect('a CLI that says it already bills extra usage stops the account, whatever the last reading said', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 50, bills: false }))
      yield* observe(kernel, { id: 'five_hour', usedPercent: 51, resetsAt: now + 4 * hour, status: 'allowed', overage: true })
      const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, strict))
      assert(refused._tag === 'ExternalAccountUnavailable')
      assert.strictEqual(refused.resetAt, now + 4 * hour)
    }),
  )
})

describe('two entries for one login', () => {
  const ana: Identity = { email: 'ana@example.test', organization: 'Ana' }
  const setup = (second: Identity) =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      yield* kernel.invoke(accountsAdd, { id: 'cc-one', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'cc-two', kind: 'claude', priority: 1 })
      yield* record(database, reading({ account: 'cc-one', now, session: 20 }), ana)
      yield* record(database, reading({ account: 'cc-two', now, session: 20 }), second)

      return { kernel, now }
    })

  it.effect('what one reports stops the other, since they fill the same windows', () =>
    Effect.gen(function* () {
      const { kernel, now } = yield* setup({ email: 'ANA@example.test ', organization: 'Ana' })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-one',
        windows: [{ id: 'five_hour', usedPercent: 100, resetsAt: now + 4 * hour, status: 'rejected' }],
      })
      const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, strict))
      assert(refused._tag === 'ExternalAccountUnavailable')
      assert.match(refused.message, /cc-one[\s\S]*cc-two/)
    }),
  )

  it.effect('a refusal of one holds the other too', () =>
    Effect.gen(function* () {
      const { kernel, now } = yield* setup(ana)
      yield* kernel.invoke(accountsMarkRefused, { account: 'cc-one', refusal: 'quota', message: 'usage limit reached', until: now + hour })
      assert.isTrue((yield* quotaOf(kernel, 'cc-two'))?.exhausted)
    }),
  )

  it.effect('the same person in another organization keeps its own windows', () =>
    Effect.gen(function* () {
      const { kernel, now } = yield* setup({ email: 'ana@example.test', organization: 'Work' })
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-one',
        windows: [{ id: 'five_hour', usedPercent: 100, resetsAt: now + 4 * hour, status: 'rejected' }],
      })
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, strict)).account, 'cc-two')
    }),
  )
})

describe('while a turn runs', () => {
  const check = (kernel: KernelShape, account = 'cc-billed') =>
    kernel.invoke(agentExternalPlanCheck, { agent: 'claude-code', threadId: 't1', account, model: 'opus' })

  it.effect('it is stopped once a report fills the window, with the reset, and by the other entry of the same login too', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      const identity: Identity = { email: 'ana@example.test', organization: 'Ana' }
      for (const id of ['cc-billed', 'cc-twin']) {
        yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
        yield* record(database, reading({ account: id, now, session: 60 }), identity)
      }
      const running = yield* check(kernel)
      assert.isNull(running.stop)
      assert.isAbove(running.nextCheckMs, 0)
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-twin',
        windows: [{ id: 'five_hour', usedPercent: 98, resetsAt: now + 4 * hour, status: 'warning' }],
      })
      const { stop } = yield* check(kernel)
      assert.strictEqual(stop?.until, now + 4 * hour)
      assert.include(stop?.message, `stopped on account cc-billed: plan spent until ${new Date(now + 4 * hour).toISOString()}`)
    }),
  )

  it.effect('it is stopped when the CLI says the provider bills it, whatever the percentage', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const now = yield* Clock.currentTimeMillis
      yield* record(database, reading({ account: 'cc-billed', now, session: 50, bills: null }))
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-billed',
        windows: [{ id: 'five_hour', usedPercent: 51, resetsAt: now + 4 * hour, status: 'allowed', overage: true }],
      })
      assert.isNotNull((yield* check(kernel)).stop)
    }),
  )

  it.effect('an old reading is taken again, and a turn is never stopped on a guess', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      yield* record(database, reading({ account: 'cc-billed', now: yield* Clock.currentTimeMillis, session: 60 }))
      const during = Effect.gen(function* () {
        const { spans, tracer } = recordingTracer()
        const { stop } = yield* check(kernel).pipe(Effect.provideService(Tracer.Tracer, tracer))

        return { stop, reads: reread(spans) }
      })
      assert.deepStrictEqual(yield* during, { stop: null, reads: [] })
      yield* TestClock.adjust(45 * minute)
      assert.deepStrictEqual(yield* during, { stop: null, reads: ['cc-billed'] })
    }),
  )

  it.effect('it goes on past a full window when extra usage is allowed or the provider does not bill it', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      for (const id of ['cc-allowed', 'cc-plain']) {
        yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
        yield* record(database, reading({ account: id, now, session: 100, bills: id === 'cc-allowed' }))
      }
      yield* kernel.invoke(accountsUpdate, { account: 'cc-allowed', allowExtraUsage: true })
      assert.isNull((yield* check(kernel, 'cc-allowed')).stop)
      assert.isNull((yield* check(kernel, 'cc-plain')).stop)
    }),
  )

  it.effect('a guarded account is read again while a turn runs, since only a reading shows that the provider bills it', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      const now = yield* Clock.currentTimeMillis
      for (const id of ['cc-billed', 'cc-plain']) {
        yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
        yield* record(database, reading({ account: id, now, session: 5, bills: id === 'cc-billed' }))
      }
      yield* TestClock.adjust(6 * minute)
      const { spans, tracer } = recordingTracer()
      for (const id of ['cc-billed', 'cc-plain']) yield* check(kernel, id).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(reread(spans), ['cc-billed'])
    }),
  )
})

describe('a login the provider is billing', () => {
  const now = 1_000 * day
  const cooldown = 15 * minute
  const before = reading({ account: 'cc-billed', now: now - 5 * minute, session: 40, billed: 20 })
  const hold = (input: { readonly billed: number; readonly allowed?: boolean; readonly before?: Quota | null; readonly at?: number }) =>
    PlanGuard.billedUntil({
      account: { allowExtraUsage: input.allowed ?? false },
      before: input.before === undefined ? before : input.before,
      reading: reading({ account: 'cc-billed', now, session: 41, billed: input.billed }),
      now: input.at ?? now,
      cooldown,
    })

  it('stays out until its session starts over once the billed amount grew, and only then', () => {
    assert.strictEqual(hold({ billed: 20.01 }), now + 4 * hour)
    assert.isUndefined(hold({ billed: 20 }), 'the same amount')
    assert.isUndefined(hold({ billed: 0 }), 'a new month starts from zero')
    assert.isUndefined(hold({ billed: 25, allowed: true }), 'the person allowed it')
    assert.isUndefined(hold({ billed: 25, before: null }), 'nothing to compare with')
    assert.isUndefined(hold({ billed: 25, before: { ...before, checkedAt: now - 6 * hour } }), 'billed in a session that may be over')
  })

  it('a later reading with the same amount does not bring it back early', () => {
    const held: Quota = { ...before, billedUntil: now + hour }
    assert.strictEqual(hold({ billed: 20, before: held }), now + hour)
    assert.isUndefined(hold({ billed: 20, before: { ...held, billedUntil: now } }))
  })

  it.effect('is refused for a turn, stopped in one, and says who billed it', () =>
    Effect.gen(function* () {
      const { kernel, database } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-billed', kind: 'claude' })
      const start = yield* Clock.currentTimeMillis
      yield* record(database, { ...reading({ account: 'cc-billed', now: start, session: 40 }), billedUntil: start + 4 * hour })
      for (const asked of [strict, request]) {
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, { ...asked, model: 'opus' }))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.match(refused.message, /the provider billed extra usage on this login/)
      }
      const { stop } = yield* kernel.invoke(agentExternalPlanCheck, { agent: 'claude-code', threadId: 't1', account: 'cc-billed', model: 'opus' })
      assert.strictEqual(stop?.until, start + 4 * hour)
      assert.include(stop?.message, 'stopped on account cc-billed')
      yield* TestClock.adjust(4 * hour)
      const after = yield* kernel.invoke(agentExternalPlanCheck, { agent: 'claude-code', threadId: 't1', account: 'cc-billed', model: 'opus' })
      assert.isNull(after.stop, 'the session started over')
    }),
  )
})
