import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount, agentExternalAccountFailed, agentExternalRateLimits } from '@notrecode/agent-runtime-contracts/accounts'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Clock, Effect, FileSystem, Option, Path, Ref, Schedule, Schema, Tracer } from 'effect'
import { TestClock } from 'effect/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import {
  accountsAdd,
  accountsDeclare,
  accountsDisable,
  accountsEnable,
  accountsList,
  accountsSignIn,
  accountsMarkRefused,
  accountsObserveRateLimits,
  accountsQuota,
  accountsRefresh,
  accountsRemove,
  accountsRemoved,
  accountsSelect,
  accountsStatus,
} from '../src/contracts.ts'
import { signInEndKind, signInEndNotices, signInEndNotificationKinds } from '../src/sign-in-end-notice.ts'
import { accountsClearRefusal, accountsRecovery, accountsUpdate } from '../src/panel-contracts.ts'
import { accountsKernel, fakeCli, recordingTracer, scratch, sentinel, withEnv } from './harness.ts'

const minute = 60_000

describe('accounts.add', () => {
  it.effect('a subscription account gets its own 0700 profile directory under the profiles root', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* accountsKernel()
      const first = yield* kernel.invoke(accountsAdd, { kind: 'claude', displayName: 'Claude Max (work)' })
      const second = yield* kernel.invoke(accountsAdd, { kind: 'claude' })
      // The default id names the account after its label when it has one, and numbers it otherwise.
      assert.strictEqual(first.id, 'claude-max-work')
      assert.strictEqual(second.id, 'claude-2')
      assert.strictEqual(first.profileDir, `${profilesRoot}/claude/claude-max-work`)
      assert.notStrictEqual(first.profileDir, second.profileDir)
      const fs = yield* FileSystem.FileSystem
      for (const directory of [profilesRoot, `${profilesRoot}/claude`, first.profileDir ?? '']) {
        const info = yield* fs.stat(directory)
        assert.strictEqual(info.mode & 0o777, 0o700, directory)
      }
      assert.deepInclude(first, { kind: 'claude', host: 'local', enabled: true, priority: 0, secret: null, allowExtraUsage: false })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-11: a confirm pressed twice acted twice. The same key adds one account and answers the repeat with it.
  it.effect('a repeated add with the same idempotency key adds one account', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const add = kernel.invoke(accountsAdd, { kind: 'api', provider: 'deepseek', secret: 'secret:DEEPSEEK_KEY', idempotencyKey: 'add-1' })
      const first = yield* add
      const again = yield* add
      assert.strictEqual(again.id, first.id)
      assert.lengthOf(yield* kernel.invoke(accountsList, {}), 1)
    }),
  )

  it.effect('an API-key account stores only the secret reference and needs a provider', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const missing = yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'api', secret: 'secret:DEEPSEEK_KEY' }))
      assert.strictEqual(missing._tag, 'InvalidAccount')
      const pasted = yield* Effect.flip(kernel.invokeEncoded('accounts.add', { kind: 'api', provider: 'deepseek', secret: sentinel }))
      assert.strictEqual(pasted._tag, 'InvalidInput')
      assert.notInclude(JSON.stringify(pasted), sentinel.slice(3))
      const account = yield* kernel.invoke(accountsAdd, { kind: 'api', provider: 'deepseek', secret: 'secret:DEEPSEEK_KEY' })
      assert.deepInclude(account, { profileDir: null, secret: 'secret:DEEPSEEK_KEY', provider: 'deepseek' })
      const wrong = yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'codex', secret: 'secret:X' }))
      assert.strictEqual(wrong._tag, 'InvalidAccount')
    }),
  )

  it.effect('rejects a duplicate id, a missing adopted profile and a remote account without a profile path', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'max', kind: 'claude' })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsAdd, { id: 'max', kind: 'codex' })))._tag, 'AccountExists')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'claude', profileDir: '/definitely/not/here' })))._tag, 'InvalidAccount')
      const remote = yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'codex', host: 'worker-1' }))
      assert.strictEqual(remote._tag, 'InvalidAccount')
      assert.match(remote._tag === 'InvalidAccount' ? remote.hint : '', /profileDir/)
    }),
  )

  it.effect('a CLI home is one account: a second id on a home another account holds is refused, naming the holder', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const max = yield* kernel.invoke(accountsAdd, { id: 'max', kind: 'claude' })
      const second = yield* Effect.flip(kernel.invoke(accountsAdd, { id: 'max-again', kind: 'claude', profileDir: max.profileDir ?? '' }))
      assert.strictEqual(second._tag, 'AccountExists')
      assert.strictEqual(second._tag === 'AccountExists' ? second.account : '', 'max')
      assert.deepStrictEqual(
        (yield* kernel.invoke(accountsList, {})).map(each => each.account.id),
        ['max'],
      )
    }),
  )

  it.effect('an id and a provider with "_" (a DSH instance id) are accepted; a leading "_" or an upper-case letter is not', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const claude = yield* kernel.invokeEncoded('accounts.add', { id: 'claude_work_51c00034cc344e32b40449e27f2be4d9', kind: 'claude' })
      assert.deepInclude(claude, { id: 'claude_work_51c00034cc344e32b40449e27f2be4d9' })
      const keyed = yield* kernel.invokeEncoded('accounts.add', { id: 'mistral_work', kind: 'api', provider: 'my_gateway', secret: 'secret:GATEWAY_KEY' })
      assert.deepInclude(keyed, { id: 'mistral_work', provider: 'my_gateway' })
      for (const id of ['_work', 'Claude_work'])
        assert.strictEqual((yield* Effect.flip(kernel.invokeEncoded('accounts.add', { id, kind: 'claude' })))._tag, 'InvalidInput', id)
    }),
  )

  it.effect('a Copilot account may sign in with a GitHub token reference: resolved at status and at spawn, never in its lease', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* accountsKernel()
      const account = yield* kernel.invoke(accountsAdd, { id: 'copilot_work', kind: 'copilot', secret: 'secret:DSH_GITHUB_COPILOT_WORK' })
      assert.deepInclude(account, { secret: 'secret:DSH_GITHUB_COPILOT_WORK', provider: null, profileDir: `${profilesRoot}/copilot/copilot_work` })
      const missing = yield* kernel.invoke(accountsStatus, { account: 'copilot_work' }).pipe(withEnv({}))
      assert.strictEqual(missing.state, 'unauthenticated')
      const signedIn = yield* kernel.invoke(accountsStatus, { account: 'copilot_work' }).pipe(withEnv({ DSH_GITHUB_COPILOT_WORK: sentinel }))
      assert.deepInclude(signedIn, { state: 'authenticated', method: 'github-token' })
      assert.notInclude(JSON.stringify(signedIn), sentinel)
      // The lease carries the reference: the turn's spawn resolves it, so no credential crosses the account seam.
      const lease = yield* kernel
        .invoke(agentExternalAccount, { agent: 'copilot', threadId: 't1', exclude: [] })
        .pipe(withEnv({ DSH_GITHUB_COPILOT_WORK: sentinel }))
      assert.deepInclude(lease.environment, { COPILOT_HOME: `${profilesRoot}/copilot/copilot_work`, COPILOT_GITHUB_TOKEN: 'secret:DSH_GITHUB_COPILOT_WORK' })
      assert.notInclude(JSON.stringify(lease), sentinel)
      // Only Copilot reads a token from its environment; a remote one would need the value on that worker.
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'codex', secret: 'secret:X' })))._tag, 'InvalidAccount')
      assert.strictEqual(
        (yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'copilot', secret: 'secret:X', host: 'worker-1', profileDir: '/w/copilot' })))._tag,
        'InvalidAccount',
      )
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'copilot', secret: 'secret:X', provider: 'github' })))._tag, 'InvalidAccount')
    }),
  )

  it.effect('an unknown kind is still refused by the widened enum', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const refused = yield* Effect.flip(kernel.invokeEncoded('accounts.add', { kind: 'nope' }))
      assert.strictEqual(refused._tag, 'InvalidInput')
      const adopt = yield* Effect.flip(kernel.invokeEncoded('accounts.adopt', { kinds: ['nope'] }))
      assert.strictEqual(adopt._tag, 'InvalidInput')
    }),
  )
})

describe('enable, disable, remove', () => {
  it.effect('disable keeps the account listed and out of routing; enable reverses it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'a', kind: 'codex' })
      yield* kernel.invoke(accountsDisable, { account: 'a' })
      assert.isFalse((yield* kernel.invoke(accountsList, {}))[0]?.account.enabled)
      const none = yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'codex' }))
      assert(none._tag === 'NoAccountAvailable')
      assert.deepStrictEqual(none.skipped, [{ account: 'a', reason: 'disabled; enable it with accounts.enable' }])
      yield* kernel.invoke(accountsEnable, { account: 'a' })
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'codex' })).account.id, 'a')
    }),
  )

  it.effect('enable with verify keeps an account that is not signed in disabled, with the sign-in step, and enables a signed-in one', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:VERIFY_KEY', enabled: false })
      const refused = yield* Effect.flip(kernel.invoke(accountsEnable, { account: 'ds', verify: true }).pipe(withEnv({})))
      assert(refused._tag === 'InvalidAccount')
      assert.match(refused.message, /ds is not signed in: .*VERIFY_KEY is not set/)
      assert.include(refused.hint, 'notre accounts sign-in --account ds')
      assert.isFalse((yield* kernel.invoke(accountsList, {}))[0]?.account.enabled)
      const enabled = yield* kernel.invoke(accountsEnable, { account: 'ds', verify: true }).pipe(withEnv({ VERIFY_KEY: sentinel }))
      assert.isTrue(enabled.enabled)
      assert.strictEqual((yield* kernel.invoke(accountsList, {}))[0]?.auth?.state, 'unverified')
    }),
  )

  it.effect('remove requires confirm: true and deletes only a profile notrecode created', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const owned = yield* kernel.invoke(accountsAdd, { id: 'owned', kind: 'claude' })
      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded('accounts.remove', { account: 'owned' }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput')
      const fs = yield* FileSystem.FileSystem
      const external = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-adopted-home-' })
      const adopted = yield* kernel.invoke(accountsAdd, { id: 'adopted', kind: 'claude', profileDir: external })
      assert.deepStrictEqual(yield* kernel.invoke(accountsRemove, { account: 'adopted', confirm: true, deleteProfile: true }), {
        account: 'adopted',
        profileDeleted: false,
      })
      assert.isTrue(yield* fs.exists(adopted.profileDir ?? ''))
      assert.deepStrictEqual(yield* kernel.invoke(accountsRemove, { account: 'owned', confirm: true, deleteProfile: true }), {
        account: 'owned',
        profileDeleted: true,
      })
      assert.isFalse(yield* fs.exists(owned.profileDir ?? ''))
      assert.deepStrictEqual(yield* kernel.invoke(accountsList, {}), [])
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsRemove, { account: 'owned', confirm: true })))._tag, 'AccountNotFound')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('accounts.signIn', () => {
  it.effect('a private profile directory that went missing is created again, mode 0700, before the instructions', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { kernel } = yield* accountsKernel()
      const account = yield* kernel.invoke(accountsAdd, { kind: 'codex' })
      const directory = account.profileDir ?? ''
      yield* fs.remove(directory, { recursive: true })
      assert.isFalse(yield* fs.exists(directory), 'the test removed the profile directory')
      const instructions = yield* kernel.invoke(accountsSignIn, { account: account.id })
      assert.isTrue(yield* fs.exists(directory))
      assert.strictEqual((yield* fs.stat(directory)).mode & 0o777, 0o700)
      assert.match(instructions.shell, /^CODEX_HOME=/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('an adopted CLI profile that disappeared is refused, naming the remove-then-adopt path', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const external = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-home-' })
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'codex-ext', kind: 'codex', profileDir: external })
      yield* fs.remove(external, { recursive: true })
      const refused = yield* Effect.flip(kernel.invoke(accountsSignIn, { account: 'codex-ext' }))
      assert.strictEqual(refused._tag, 'InvalidAccount')
      if (refused._tag !== 'InvalidAccount') return
      assert.match(refused.hint, /accounts\.remove codex-ext, then accounts\.adopt or accounts\.add/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  // Owner 2026-12-17: `notre accounts sign-in` answered `status: null`, the person ran `claude auth login` by hand, and the
  // card stayed on "Sign in again": nothing read the status again until its TTL ran out.
  it.effect(
    'a handed-out sign-in line is watched: the account reads signed in once the CLI says so, without another call',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const where = yield* scratch
        const signedInFile = `${where.profilesRoot}.signed-in`
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: false, signedInFile } }), probeTimeoutMs: 2_000 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        const instructions = yield* kernel.invoke(accountsSignIn, { account: 'cc-1' })
        assert.isNull(instructions.status)
        yield* fs.writeFileString(signedInFile, '')
        // The watch is asleep after one yield, and reads for the first time five seconds later. The CLI's own bound is on
        // the same stopped clock, so only the read's end moves on from here.
        yield* Effect.yieldNow
        yield* TestClock.adjust('5 seconds')
        const auth = yield* kernel.invoke(accountsList, {}).pipe(
          Effect.map(views => views.find(view => view.account.id === 'cc-1')?.auth?.state ?? null),
          Effect.repeat({ until: state => state === 'authenticated', schedule: Schedule.spaced('20 millis') }),
          Effect.timeout('12 seconds'),
          TestClock.withLive,
        )
        assert.strictEqual(auth, 'authenticated')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
  // Owner 2026-12-17: the watch read every 5 s for 15 minutes. It now slows down, and a refresh (the status bar's when
  // the person comes back to the page) reads a watched sign-in at once instead of waiting for the next re-check.
  it.live(
    'a refresh reads a watched sign-in at once, even inside the status TTL',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const where = yield* scratch
        const signedInFile = `${where.profilesRoot}.signed-in`
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: false, signedInFile } }), probeTimeoutMs: 2_000 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        const [before] = yield* kernel.invoke(accountsRefresh, {})
        assert.strictEqual(before?.auth?.state, 'unauthenticated')
        yield* kernel.invoke(accountsSignIn, { account: 'cc-1' })
        yield* fs.writeFileString(signedInFile, '')
        const [after] = yield* kernel.invoke(accountsRefresh, {})
        assert.strictEqual(after?.auth?.state, 'authenticated')
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
  // A turn that waits for a sign-in counts how often it was woken, so a check of an account that never signed out stays quiet.
  it.live('a sign-in wakes the waiting turns once, not again on every status check that still reads it', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const woken = yield* Ref.make(0)
      const signal = defineOperation({
        id: 'runs.signal',
        kind: 'mutation',
        description: 'Counts the signals.',
        input: Schema.Struct({ event: Schema.String }),
        output: Schema.Struct({}),
      })
      const { kernel } = yield* accountsKernel({
        accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true } }), probeTimeoutMs: 2_000 },
        plugins: [
          definePlugin({
            id: 'fixture-signal',
            version: '1.0.0',
            operations: [signal],
            setup: Effect.succeed([
              contribute(signal).impl({
                name: 'count',
                run: () =>
                  Effect.as(
                    Ref.update(woken, count => count + 1),
                    {},
                  ),
              }),
            ]),
          }),
        ],
      })
      yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
      const first = yield* kernel.invoke(accountsStatus, { account: 'cc-1' })
      assert.strictEqual(first.state, 'authenticated')
      assert.strictEqual(yield* Ref.get(woken), 1)
      yield* kernel.invoke(accountsStatus, { account: 'cc-1' })
      assert.strictEqual(yield* Ref.get(woken), 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
  it.effect('an interactive login is refused to a transport caller, while the instructions still answer', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
      const grant = new Set(['accounts.signIn'])
      const refused = yield* Effect.flip(
        kernel.invoke(accountsSignIn, { account: 'codex-1', mode: 'interactive' }).pipe(Effect.provideService(CallerGrant, grant)),
      )
      assert.strictEqual(refused._tag, 'InvalidAccount')
      if (refused._tag !== 'InvalidAccount') return
      assert.match(refused.hint, /mode: 'instructions'/)
      const instructions = yield* kernel.invoke(accountsSignIn, { account: 'codex-1' }).pipe(Effect.provideService(CallerGrant, grant))
      assert.match(instructions.shell, /^CODEX_HOME=/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('accounts.select', () => {
  const three = (kernel: KernelShape) =>
    Effect.all([
      kernel.invoke(accountsAdd, { id: 'low', kind: 'claude', priority: 2 }),
      kernel.invoke(accountsAdd, { id: 'high', kind: 'claude', priority: 0 }),
      kernel.invoke(accountsAdd, { id: 'mid', kind: 'claude', priority: 1 }),
    ])

  it.effect('priority picks the lowest priority and lists the rest as alternatives', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* three(kernel)
      const selection = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
      assert.strictEqual(selection.account.id, 'high')
      assert.deepStrictEqual(selection.alternatives, ['mid', 'low'])
      assert.strictEqual(selection.strategy, 'priority')
    }),
  )

  it.effect('round-robin spreads selections over every usable account', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { strategy: 'round-robin' } })
      yield* three(kernel)
      const picked: Array<string> = []
      for (const step of [1, 2, 3, 4]) {
        yield* TestClock.adjust(step)
        picked.push((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id)
      }
      assert.deepStrictEqual(picked, ['high', 'mid', 'low', 'high'])
    }),
  )

  it.effect('sticky keeps a thread on its account while it stays usable, and moves it when it is exhausted', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* three(kernel)
      const pinned = yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'round-robin', thread: 't1' })
      yield* TestClock.adjust(1)
      yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'round-robin', thread: 't2' })
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'sticky', thread: 't1' })).account.id, pinned.account.id)
      yield* kernel.invoke(accountsMarkRefused, { account: pinned.account.id, refusal: 'quota', message: 'usage limit reached' })
      const moved = yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'sticky', thread: 't1' })
      assert.notStrictEqual(moved.account.id, pinned.account.id)
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude', strategy: 'sticky', thread: 't1' })).account.id, moved.account.id)
    }),
  )

  it.effect('a quota refusal skips the account until the cool-down, then it is used again', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { exhaustedCooldownMs: 10 * minute } })
      yield* three(kernel)
      const view = yield* kernel.invoke(accountsMarkRefused, { account: 'high', refusal: 'quota', message: 'Claude AI usage limit reached' })
      assert.isTrue(view.quota?.exhausted)
      assert.strictEqual(view.quota?.exhaustedUntil, 10 * minute)
      const fallback = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
      assert.strictEqual(fallback.account.id, 'mid')
      assert.match(fallback.skipped.find(entry => entry.account === 'high')?.reason ?? '', /quota exhausted until .*usage limit reached/)
      yield* TestClock.adjust(10 * minute)
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'high')
      assert.isFalse((yield* kernel.invoke(accountsList, {})).find(entry => entry.account.id === 'high')?.quota?.exhausted)
    }),
  )

  it.effect('a sign-in refusal skips the account; exclude skips the ones a request already tried', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* three(kernel)
      yield* kernel.invoke(accountsMarkRefused, { account: 'high', refusal: 'auth', message: 'Not logged in' })
      const selection = yield* kernel.invoke(accountsSelect, { kind: 'claude', exclude: ['mid'] })
      assert.strictEqual(selection.account.id, 'low')
      assert.deepStrictEqual(
        selection.skipped.map(entry => entry.account),
        ['mid', 'high'],
      )
      const none = yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'claude', exclude: ['mid', 'low'] }))
      assert(none._tag === 'NoAccountAvailable')
      assert.match(none.hint, /accounts\.signIn/)
    }),
  )

  it.effect('a recorded sign-out is re-probed before a turn is refused: the key exported since is found', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const added = yield* kernel.invoke(accountsAdd, { kind: 'api', provider: 'deepseek', secret: 'secret:DEEPSEEK_KEY' })
      // The key was not in the environment when the reading was taken, so a fresh sign-out is on record.
      const signedOut = yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'api', provider: 'deepseek' }).pipe(withEnv({})))
      assert(signedOut._tag === 'NoAccountAvailable')
      assert.match(signedOut.skipped.find(entry => entry.account === added.id)?.reason ?? '', /signed out/)
      // The person exported the key in their shell: the next turn finds it, with no `notre accounts status` in between.
      const selected = yield* kernel.invoke(accountsSelect, { kind: 'api', provider: 'deepseek' }).pipe(withEnv({ DEEPSEEK_KEY: sentinel }))
      assert.strictEqual(selected.account.id, added.id)
    }),
  )

  it.effect('labels and hosts narrow the candidates; an unknown strategy says which ones exist', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'team', kind: 'codex', labels: ['team'] })
      yield* kernel.invoke(accountsAdd, { id: 'solo', kind: 'codex', priority: -1 })
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'codex', labels: ['team'] })).account.id, 'team')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'codex', host: 'worker-9' })))._tag, 'NoAccountAvailable')
      const unknown = yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'codex', strategy: 'cheapest' }))
      assert(unknown._tag === 'InvalidAccount')
      assert.match(unknown.hint, /most-remaining/)
    }),
  )

  it.effect('an account labelled council is kept for councils: routing skips it unless the request asks for that label', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'council-seat', kind: 'codex', labels: ['adopted'], priority: -1 })
      yield* kernel.invoke(accountsAdd, { id: 'everyday', kind: 'codex' })
      const marked = yield* kernel.invoke(accountsUpdate, { account: 'council-seat', labels: ['adopted', 'council', 'council'] })
      assert.deepStrictEqual(marked.labels, ['adopted', 'council'])
      const [listed] = yield* kernel.invoke(accountsList, { kind: 'codex', enabled: true })
      assert.deepStrictEqual(listed?.account.labels, ['adopted', 'council'], 'the labels are stored, not only answered')
      const routed = yield* kernel.invoke(accountsSelect, { kind: 'codex' })
      assert.strictEqual(routed.account.id, 'everyday')
      assert.deepStrictEqual(routed.alternatives, [])
      assert.deepStrictEqual(
        routed.skipped.find(skip => skip.account === 'council-seat'),
        { account: 'council-seat', reason: 'kept for councils (label council)' },
      )
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'codex', labels: ['council'] })).account.id, 'council-seat')
      yield* kernel.invoke(accountsRemove, { account: 'everyday', confirm: true })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'codex' })))._tag, 'NoAccountAvailable')
    }),
  )
})

describe('external agent turns', () => {
  // Council 2026-12-19 (codex-hook-trust r1): with `codexHookTrust: notrecodeHomes`, a launch writes Codex's hook trust
  // only into a home notrecode made, judged on real paths, so the person's own ~/.codex, an adopted home and a link to
  // one are never written on their own.
  it.effect('a lease owns only a home notrecode made: an adopted home and a link to one under the profiles root are the person’s', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* accountsKernel()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const own = yield* fs.makeTempDirectoryScoped({ prefix: 'codex-own-' })
      yield* kernel.invoke(accountsAdd, { id: 'made', kind: 'codex' })
      yield* kernel.invoke(accountsAdd, { id: 'adopted', kind: 'codex', profileDir: own, priority: 1 })
      const link = path.join(profilesRoot, 'codex', 'linked')
      yield* fs.symlink(own, link)
      yield* kernel.invoke(accountsRemove, { account: 'adopted', confirm: true })
      yield* kernel.invoke(accountsAdd, { id: 'linked', kind: 'codex', profileDir: link, priority: 2 })
      yield* kernel.invoke(accountsAdd, { id: 'adopted', kind: 'codex', profileDir: yield* fs.makeTempDirectoryScoped({ prefix: 'codex-own-' }), priority: 3 })
      const ownsHome = (account: string) =>
        Effect.map(
          kernel.invoke(agentExternalAccount, {
            agent: 'codex',
            threadId: `t-${account}`,
            exclude: ['made', 'adopted', 'linked'].filter(other => other !== account),
          }),
          lease => [lease.account, lease.ownsHome],
        )
      assert.deepStrictEqual(yield* ownsHome('made'), ['made', true])
      assert.deepStrictEqual(yield* ownsHome('adopted'), ['adopted', false])
      assert.deepStrictEqual(yield* ownsHome('linked'), ['linked', false])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('agent.external.account leases the selected profile as environment; a refusal moves the next lease', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'cc-b', kind: 'claude', priority: 1 })
      const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(lease, {
        account: 'cc-a',
        environment: { CLAUDE_CONFIG_DIR: `${profilesRoot}/claude/cc-a`, ANTHROPIC_API_KEY: null, ANTHROPIC_AUTH_TOKEN: null, CLAUDE_CODE_OAUTH_TOKEN: null },
        ownsHome: true,
        pick: { by: 'ranked', strategy: 'priority', skipped: [] },
      })
      const answer = yield* kernel.invoke(agentExternalAccountFailed, {
        agent: 'claude-code',
        threadId: 't1',
        account: 'cc-a',
        reason: 'quota',
        message: 'Claude AI usage limit reached',
      })
      assert.deepStrictEqual(answer, { retry: true })
      const next = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: ['cc-a'] })
      assert.strictEqual(next.account, 'cc-b')
      // The refusal is recorded, so a later turn skips cc-a without trying it.
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't2', exclude: [] })).account, 'cc-b')
      const codex = yield* kernel.invoke(agentExternalAccount, { agent: 'codex', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(codex, { account: null, environment: {} }, 'no codex account: the CLI keeps its own login')
      const unmapped = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-hang', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(unmapped, { account: null, environment: {} }, 'an agent no `agents` entry maps keeps its own login')
      const exhausted = yield* Effect.flip(kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: ['cc-b'] }))
      assert(exhausted._tag === 'ExternalAccountUnavailable')
      assert.match(exhausted.message, /cc-a \(quota exhausted/)
    }),
  )

  it.effect('an agy quota refusal spends one group of models, not the account: the turn fails alone and the next turn still leases it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      const fs = yield* FileSystem.FileSystem
      yield* kernel.invoke(accountsAdd, { id: 'agy', kind: 'antigravity', profileDir: yield* fs.makeTempDirectoryScoped({ prefix: 'agy-' }) })
      const answer = yield* kernel.invoke(agentExternalAccountFailed, {
        agent: 'antigravity',
        threadId: 't1',
        account: 'agy',
        reason: 'quota',
        message: 'You have reached your Gemini weekly limit',
      })
      assert.deepStrictEqual(answer, { retry: false })
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, { agent: 'antigravity', threadId: 't2', exclude: [] })).account, 'agy')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

/** Accounts whose readings a call re-read through a CLI, one entry per read (the harness points every CLI nowhere). */
const readAccounts = (spans: ReadonlyArray<Tracer.NativeSpan>) =>
  spans.filter(span => span.name === 'accounts refresh account').map(span => String(span.attributes.get('account.id')))

describe('fresh readings without probe processes', () => {
  const reset = 30 * minute

  it.effect("a turn's rate-limit report becomes the quota reading; a select then reads no CLI", () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
      yield* kernel.invoke(agentExternalRateLimits, {
        agent: 'claude-code',
        threadId: 't1',
        account: 'cc-a',
        windows: [
          { id: 'five_hour', usedPercent: 42, resetsAt: reset, status: 'allowed' },
          { id: 'seven_day', usedPercent: 10, resetsAt: 7 * 24 * 60 * minute, status: 'allowed' },
        ],
      })
      const [view] = yield* kernel.invoke(accountsList, {})
      assert.deepInclude(view?.quota, { state: 'known', remainingPercent: 58, exhausted: false })
      assert.deepStrictEqual(
        view?.quota?.windows.map(window => [window.id, window.label, window.kind, window.usedPercent]),
        [
          ['five_hour', 'Session', 'session', 42],
          ['seven_day', 'Weekly', 'weekly', 10],
        ],
      )
      assert.deepStrictEqual(
        view?.left,
        { session: { percent: 58, resetsAt: reset }, week: { percent: 90, resetsAt: 7 * 24 * 60 * minute } },
        'what is left of the session and the week, with their resets, so a reader does not subtract per window',
      )
      assert.strictEqual(view?.auth?.state, 'authenticated', 'only a signed-in session reports plan windows')
      const selection = yield* kernel.invoke(accountsSelect, { kind: 'claude' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.strictEqual(selection.account.id, 'cc-a')
      assert.deepStrictEqual(readAccounts(spans), [], 'fresh readings start no process')
      assert.isFalse(spans.some(span => span.name === 'account cli run'))

      // The next report names one window: it is merged, the other keeps its value.
      const merged = yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-a',
        windows: [{ id: 'seven_day', usedPercent: 30, resetsAt: null, status: 'warning' }],
      })
      assert.deepStrictEqual(
        merged.windows.map(window => [window.id, window.usedPercent, window.resetsAt]),
        [
          ['five_hour', 42, reset],
          ['seven_day', 30, 7 * 24 * 60 * minute],
        ],
      )
    }),
  )

  it.effect("a full week of one model neither holds the account past its session's reset nor is named as what spent it", () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
      const spent = yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-a',
        windows: [
          { id: 'five_hour', usedPercent: 100, resetsAt: reset, status: 'rejected' },
          { id: 'seven_day_opus', usedPercent: 100, resetsAt: reset + 5 * 24 * 60 * minute, status: 'rejected' },
        ],
      })
      assert.deepInclude(spent, { exhausted: true, exhaustedUntil: reset, reason: 'plan spent: Session' })
    }),
  )

  it.effect('a rejected plan window exhausts the account until its reset; an admitted turn lifts a runtime cool-down', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { exhaustedCooldownMs: 60 * minute } })
      yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'cc-b', kind: 'claude', priority: 1 })
      const rejected = yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-a',
        windows: [{ id: 'five_hour', usedPercent: null, resetsAt: reset, status: 'rejected' }],
      })
      assert.deepInclude(rejected, { exhausted: true, exhaustedUntil: reset, reason: 'plan spent: Session' })
      // The runtime's refusal that follows takes the reset the event reported, not the cool-down.
      const refused = yield* kernel.invoke(accountsMarkRefused, { account: 'cc-a', refusal: 'quota', message: 'usage limit reached' })
      assert.strictEqual(refused.quota?.exhaustedUntil, reset)
      const fallback = yield* kernel.invoke(accountsSelect, { kind: 'claude' })
      assert.strictEqual(fallback.account.id, 'cc-b')
      assert.match(fallback.skipped[0]?.reason ?? '', /quota exhausted until 1970-01-01T00:30:00/)

      // A model-scoped window at its limit never exhausts the account.
      const scoped = yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-b',
        windows: [{ id: 'seven_day_opus', usedPercent: null, resetsAt: reset, status: 'rejected' }],
      })
      assert.deepInclude(scoped, { exhausted: false, remainingPercent: null })

      yield* kernel.invoke(accountsMarkRefused, { account: 'cc-b', refusal: 'quota', message: 'rate limit' })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'claude' })))._tag, 'NoAccountAvailable')
      const admitted = yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-b',
        windows: [{ id: 'five_hour', usedPercent: 20, resetsAt: reset, status: 'allowed' }],
      })
      assert.isFalse(admitted.exhausted)
      assert.strictEqual((yield* kernel.invoke(accountsSelect, { kind: 'claude' })).account.id, 'cc-b')
    }),
  )

  it.effect('select re-reads only stale accounts: never read, past the TTL, or past a window reset; never an exhausted one', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel({ accounts: { quotaTtlMs: 10 * minute, statusTtlMs: 10 * minute } })
      const select = kernel.invoke(accountsSelect, { kind: 'claude' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      const observe = (account: string, usedPercent: number) =>
        kernel.invoke(accountsObserveRateLimits, { account, windows: [{ id: 'five_hour', usedPercent, resetsAt: reset, status: 'allowed' }] })
      for (const id of ['fresh', 'never', 'spent']) yield* kernel.invoke(accountsAdd, { id, kind: 'claude' })
      yield* observe('fresh', 10)
      yield* kernel.invoke(accountsMarkRefused, { account: 'spent', refusal: 'quota', message: 'usage limit reached', until: 60 * minute })
      yield* select
      assert.deepStrictEqual(readAccounts(spans), ['never'], 'one read for the account with no reading; none for the fresh or the exhausted one')

      spans.length = 0
      yield* observe('never', 20)
      yield* select
      assert.deepStrictEqual(readAccounts(spans), [], 'every reading is fresh now')

      // The session window resets at 30 minutes: the reading describes a period that is over, before the 10-minute TTL ends.
      yield* TestClock.adjust(25 * minute)
      yield* observe('fresh', 15)
      yield* observe('never', 25)
      yield* TestClock.adjust(5 * minute)
      yield* select
      assert.sameMembers(readAccounts(spans), ['fresh', 'never'])
    }),
  )

  it.effect('probeOnSelect: false never reads; accounts.refresh reads the stale ones and returns them', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      yield* kernel.invoke(accountsAdd, { id: 'cc-a', kind: 'claude' })
      yield* kernel.invoke(accountsSelect, { kind: 'claude' }).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(readAccounts(spans), [])
      const views = yield* kernel.invoke(accountsRefresh, {}).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(readAccounts(spans), ['cc-a'])
      assert.deepStrictEqual(
        views.map(view => view.account.id),
        ['cc-a'],
      )
    }),
  )

  it.effect('after a quota read that failed, the next refresh starts the status read beside the quota read, not after it', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      // Each status read notes whether the quota read was still open when it started.
      const quotaOpenAtStatus: Array<boolean> = []
      const spans: Array<Tracer.NativeSpan> = []
      const tracer = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          if (span.name === 'accounts status') quotaOpenAtStatus.push(spans.some(each => each.name === 'accounts quota' && each.status._tag === 'Started'))
          spans.push(span)
          return span
        },
      })
      const { kernel } = yield* accountsKernel({
        accounts: { cli: fakeCli(where.fakeCli, { 'codex-1': { loggedIn: true, appServerError: 'Error: failed to initialize sqlite state runtime' } }) },
      })
      yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
      yield* kernel.invoke(accountsRefresh, {}).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(quotaOpenAtStatus, [false], 'the first read waits for the quota: a known quota would skip the status read')
      yield* TestClock.adjust(5 * minute)
      yield* kernel.invoke(accountsRefresh, {}).pipe(Effect.provideService(Tracer.Tracer, tracer))
      assert.deepStrictEqual(quotaOpenAtStatus, [false, true], 'the quota read failed last time, so the status read starts with it')
    }),
  )

  it.effect('the background refresher is off by default; with refreshIntervalMs it re-reads stale accounts on its own', () =>
    Effect.gen(function* () {
      const quiet = yield* accountsKernel()
      yield* quiet.kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:BACKGROUND_KEY_UNSET' })
      yield* TestClock.adjust(60 * minute)
      assert.isNull((yield* quiet.kernel.invoke(accountsList, {}))[0]?.auth)

      const { kernel } = yield* accountsKernel({ accounts: { refreshIntervalMs: minute } })
      yield* kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:BACKGROUND_KEY_UNSET' })
      assert.isNull((yield* kernel.invoke(accountsList, {}))[0]?.auth, 'a boot reads nothing')
      yield* TestClock.adjust(minute)
      const [view] = yield* kernel.invoke(accountsList, {})
      assert.strictEqual(view?.auth?.state, 'unauthenticated')
      assert.match(view?.auth?.detail ?? '', /BACKGROUND_KEY_UNSET/)
    }),
  )
})

describe('API-key account statuses', () => {
  // Owner 2026-12-17: Usage → Tools showed secrets.lookup 314 and secrets.backend.get 940 in a week, all from the
  // status bar's refresh re-resolving every API key (a keychain process each) once its status passed the 5 minute TTL.
  it.effect('a key that resolved is not resolved again by a refresh; an explicit status read still checks it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:DS_KEY' })
      const [first] = yield* kernel.invoke(accountsRefresh, {}).pipe(withEnv({ DS_KEY: sentinel }))
      assert.strictEqual(first?.auth?.state, 'unverified')
      yield* TestClock.adjust(60 * minute)
      const [later] = yield* kernel.invoke(accountsRefresh, {}).pipe(withEnv({}))
      assert.deepStrictEqual(later?.auth, first?.auth, 'the refresh left the resolved key alone')
      const asked = yield* kernel.invoke(accountsStatus, { account: 'ds' }).pipe(withEnv({}))
      assert.strictEqual(asked.state, 'unauthenticated')
    }),
  )

  it.effect('a key that resolved is read again by the refresh after 6 hours, so a removed key shows', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:DS_KEY' })
      yield* kernel.invoke(accountsRefresh, {}).pipe(withEnv({ DS_KEY: sentinel }))
      yield* TestClock.adjust(6 * 60 * minute)
      const [later] = yield* kernel.invoke(accountsRefresh, {}).pipe(withEnv({}))
      assert.strictEqual(later?.auth?.state, 'unauthenticated')
    }),
  )

  // 2026-12-18: commandcode-1's key had expired server-side, yet accounts.status said "authenticated" because the secret
  // still resolved, and every refresh wiped the refusal a turn had recorded.
  it.effect('a provider refusal outlasts a secret that still resolves, until accounts.clearRefusal lifts it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'cc', kind: 'api', provider: 'commandcode', secret: 'secret:CC_KEY' })
      const env = withEnv({ CC_KEY: sentinel })
      assert.strictEqual((yield* kernel.invoke(accountsStatus, { account: 'cc' }).pipe(env)).state, 'unverified')
      yield* kernel.invoke(accountsMarkRefused, { account: 'cc', refusal: 'auth', message: 'Your API key has expired.' })
      const refused = yield* kernel.invoke(accountsStatus, { account: 'cc' }).pipe(env)
      assert.deepInclude(refused, { state: 'unauthenticated', method: 'api-key', providerAnswer: 'refused' })
      assert.include(refused.detail, 'Your API key has expired.')
      assert.include(refused.detail, 'store a new key under secret:CC_KEY')
      const [recovery] = yield* kernel.invoke(accountsRecovery, { account: 'cc' })
      assert.include(recovery?.hint ?? '', 'accounts.clearRefusal')
      yield* kernel.invoke(accountsClearRefusal, { account: 'cc' }).pipe(env)
      assert.strictEqual((yield* kernel.invoke(accountsList, {}))[0]?.auth?.state, 'unverified')
    }),
  )
})

describe('API-key accounts never expose the key', () => {
  it.effect('status checks the reference resolves; login, list, errors and spans never contain the value', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel()
      yield* kernel.invoke(accountsAdd, { id: 'ds', kind: 'api', provider: 'deepseek', secret: 'secret:DS_KEY' })
      const resolved = yield* kernel.invoke(accountsStatus, { account: 'ds' }).pipe(withEnv({ DS_KEY: sentinel }), Effect.provideService(Tracer.Tracer, tracer))
      assert.deepInclude(resolved, { state: 'unverified', method: 'api-key', detail: 'secret:DS_KEY resolves; no provider answer has confirmed the key yet' })
      const missing = yield* kernel.invoke(accountsStatus, { account: 'ds' }).pipe(withEnv({}), Effect.provideService(Tracer.Tracer, tracer))
      assert.strictEqual(missing.state, 'unauthenticated')
      assert.match(missing.detail, /DS_KEY is not set/)
      const login = yield* kernel.invoke(accountsSignIn, { account: 'ds' }).pipe(withEnv({ DS_KEY: sentinel }))
      assert.strictEqual(login.shell, 'export DS_KEY=…')
      const everything = JSON.stringify([
        resolved,
        missing,
        login,
        yield* kernel.invoke(accountsList, {}),
        spans.map(span => ({ name: span.name, attributes: [...span.attributes.entries()], events: span.events })),
      ])
      assert.notInclude(everything, sentinel)
    }),
  )
})

/** The shape of fleet's `fleet.run`, which ai-accounts calls by id to create a remote profile. */
const fleetRun = defineOperation({
  id: 'fleet.run',
  kind: 'mutation',
  input: Schema.Struct({
    command: Schema.String,
    workerId: Schema.optionalKey(Schema.String),
    placement: Schema.optionalKey(Schema.String),
    timeoutMs: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Struct({
    placement: Schema.Struct({ workerId: Schema.String }),
    result: Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), stdout: Schema.String, stderr: Schema.String }),
  }),
})

/**
 * A stand-in for the worker holding a profile: `mkdir` there succeeds without spawning anything here. The claim in this
 * file is which account is leased, not the remote command; `cli.system.test.ts` runs the real commands through it.
 */
const standInWorker = definePlugin({
  id: 'fake-fleet',
  version: '1.0.0',
  operations: [fleetRun],
  setup: Effect.succeed([
    contribute(fleetRun).impl({
      name: 'stand-in',
      run: input => Effect.succeed({ placement: { workerId: input.workerId ?? 'here' }, result: { exitCode: 0, stdout: '', stderr: '' } }),
    }),
  ]),
})

describe('turns on the worker that holds the account', () => {
  const remoteOnly = (kernel: KernelShape, id: string) =>
    kernel.invoke(accountsAdd, { id, kind: 'claude', host: 'w1', profileDir: `/srv/notrecode/profiles/claude/${id}` })

  it.effect('remoteTurns is off by default: a remote account is not leased and the CLI keeps its own login', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [standInWorker] })
      yield* remoteOnly(kernel, 'claude-r')
      const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(lease, { account: null, environment: {} })
    }),
  )

  it.effect('remoteTurns leases the remote account and names its worker, with the profile environment it runs as there', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* accountsKernel({ accounts: { remoteTurns: true, probeOnSelect: false }, plugins: [standInWorker] })
      yield* remoteOnly(kernel, 'claude-r')
      const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(lease, {
        account: 'claude-r',
        environment: {
          CLAUDE_CONFIG_DIR: '/srv/notrecode/profiles/claude/claude-r',
          ANTHROPIC_API_KEY: null,
          ANTHROPIC_AUTH_TOKEN: null,
          CLAUDE_CODE_OAUTH_TOKEN: null,
        },
        host: 'w1',
        pick: { by: 'ranked', strategy: 'priority', skipped: [] },
      })
      // The local kind still wins when it has a usable account: remote is a fallback, not a preference.
      yield* kernel.invoke(accountsAdd, { id: 'claude-local', kind: 'claude' })
      const local = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] })
      assert.deepStrictEqual(local, {
        account: 'claude-local',
        environment: {
          CLAUDE_CONFIG_DIR: `${profilesRoot}/claude/claude-local`,
          ANTHROPIC_API_KEY: null,
          ANTHROPIC_AUTH_TOKEN: null,
          CLAUDE_CODE_OAUTH_TOKEN: null,
        },
        ownsHome: true,
        pick: { by: 'ranked', strategy: 'priority', skipped: [] },
      })
    }),
  )

  it.effect('a refusal names every skipped account, from this machine and the workers', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { remoteTurns: true, probeOnSelect: false }, plugins: [standInWorker] })
      yield* remoteOnly(kernel, 'claude-r1')
      yield* remoteOnly(kernel, 'claude-r2')
      yield* kernel.invoke(accountsDisable, { account: 'claude-r1' })
      yield* kernel.invoke(accountsDisable, { account: 'claude-r2' })
      const failure = yield* Effect.flip(kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [] }))
      assert(failure._tag === 'ExternalAccountUnavailable')
      assert.match(failure.message, /claude-r1 \(disabled/)
      assert.match(failure.message, /claude-r2 \(disabled/)
    }),
  )
})

/** Each account's fake CLI answers from the fixture keyed by the profile directory it receives, so a wrong answer proves a shared profile. */
const spawns = { timeout: 15_000 }

describe('several accounts per provider', () => {
  it.live(
    'two OpenCode Go accounts get their own profile directories and the CLI answers per profile',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel, profilesRoot } = yield* accountsKernel({
          accounts: {
            cli: fakeCli(where.fakeCli, {
              'opencode-go-mine': { loggedIn: true },
              'opencode-go-work': { loggedIn: false },
            }),
            probeOnSelect: false,
          },
        })
        const mine = yield* kernel.invoke(accountsAdd, { kind: 'opencode', id: 'opencode-go-mine' })
        const maxwell = yield* kernel.invoke(accountsAdd, { kind: 'opencode', id: 'opencode-go-work' })
        assert.strictEqual(mine.profileDir, `${profilesRoot}/opencode/opencode-go-mine`)
        assert.strictEqual(maxwell.profileDir, `${profilesRoot}/opencode/opencode-go-work`)
        assert.notStrictEqual(mine.profileDir, maxwell.profileDir, 'one profile directory per account, never a shared one')
        const alanStatus = yield* kernel.invoke(accountsStatus, { account: 'opencode-go-mine' })
        const maxwellStatus = yield* kernel.invoke(accountsStatus, { account: 'opencode-go-work' })
        assert.deepInclude(alanStatus, { state: 'authenticated', method: 'opencode-console' })
        assert.strictEqual(maxwellStatus.state, 'unauthenticated')
        assert.deepStrictEqual(
          (yield* kernel.invoke(accountsSelect, { kind: 'opencode' })).account.id,
          'opencode-go-mine',
          'only the signed-in profile is routeable',
        )
      }),
    spawns,
  )
})

describe('a Vibe account signs in to its subscription, not to an ambient API key', () => {
  /** An ambient key in this process, restored after: the child inherits the process environment, so it must be removed. */
  const withAmbientKey = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.env.MISTRAL_API_KEY
        process.env.MISTRAL_API_KEY = sentinel
        return previous
      }),
      () => effect,
      previous =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.MISTRAL_API_KEY
          else process.env.MISTRAL_API_KEY = previous
        }),
    )

  it.live(
    'login turns the CLI OIDC session on and the API key off, in the profile the account names',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'vibe-work': { loggedIn: true }, 'vibe-personal': { loggedIn: true } }), probeOnSelect: false },
        })
        const work = yield* kernel.invoke(accountsAdd, { id: 'vibe-work', kind: 'vibe' })
        const personal = yield* kernel.invoke(accountsAdd, { id: 'vibe-personal', kind: 'vibe' })
        assert.notStrictEqual(work.profileDir, personal.profileDir, 'each subscription profile stays its own')
        const instructions = yield* withAmbientKey(kernel.invoke(accountsSignIn, { account: 'vibe-work' }))
        // `env -u MISTRAL_API_KEY` with the flag set: an inherited key cannot win over the browser sign-in.
        assert.match(instructions.shell, /^env -u MISTRAL_API_KEY /)
        assert.match(instructions.shell, / VIBE_CLI_OIDC_ENABLED=1 /)
        assert.include(instructions.shell, `VIBE_HOME=${work.profileDir ?? ''} `)
        assert.notInclude(instructions.shell, sentinel, 'a key in the environment is never printed')
        assert.deepInclude(instructions.environment, { VIBE_CLI_OIDC_ENABLED: '1', VIBE_HOME: work.profileDir ?? '' })
        assert.notProperty(instructions.environment, 'MISTRAL_API_KEY')
        assert.match(instructions.shell, /--setup/, 'the official setup interaction, never the OAuth files')
        // The interactive sign-in spawns the same environment the instructions render.
        const ran = yield* withAmbientKey(kernel.invoke(accountsSignIn, { account: 'vibe-personal', mode: 'interactive' }))
        assert.strictEqual(ran.shell, (yield* withAmbientKey(kernel.invoke(accountsSignIn, { account: 'vibe-personal' }))).shell)
        assert.match(ran.shell, /^env -u MISTRAL_API_KEY /)
        assert.match(ran.shell, / VIBE_CLI_OIDC_ENABLED=1 /)
        assert.include(ran.shell, `VIBE_HOME=${personal.profileDir ?? ''} `)
        assert.notInclude(ran.shell, work.profileDir ?? '', 'the requested profile, never another account')
      }),
    spawns,
  )
})

describe('sign-in state from the last recorded outcome', () => {
  it.live(
    'Copilot records its CLI login and a refused turn instead of a permanent unknown, each with its time',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'copilot-1': { loggedIn: true } }), probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        assert.strictEqual((yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })).state, 'unknown', 'nothing recorded yet')
        yield* kernel.invoke(accountsMarkRefused, { account: 'copilot-1', refusal: 'auth', message: 'authentication failed' })
        const refused = yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
        assert.strictEqual(refused.state, 'unauthenticated')
        assert.match(refused.detail, /authentication failed/)
        const signedIn = yield* kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' })
        assert.strictEqual(signedIn.status?.state, 'authenticated')
        const after = yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
        assert.strictEqual(after.state, 'authenticated')
        assert.strictEqual(after.checkedAt, signedIn.status?.checkedAt, 'the recorded outcome keeps the time it was seen')
      }),
    spawns,
  )

  it.effect('Copilot is verified on the server from its CLI’s own sign-in record in the profile, never its token', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ accounts: { probeOnSelect: false } })
      const fs = yield* FileSystem.FileSystem
      const account = yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
      const config = `${account.profileDir ?? ''}/config.json`
      const before = yield* Effect.flip(kernel.invoke(accountsEnable, { account: 'copilot-1', verify: true }))
      assert.match(before.message, /records no signed-in user/, 'nobody signed in yet: verify refuses with the next step')
      // What `copilot login` 1.0.98 leaves behind: comment lines, the user record, and a token key that must stay unread.
      const record = { loggedInUsers: [{ host: 'https://github.com', login: 'octo' }], lastLoggedInUser: { host: 'https://github.com', login: 'octo' } }
      yield* fs.writeFileString(
        config,
        `// managed by copilot\n// do not edit\n${JSON.stringify({ ...record, copilotTokens: { 'https://github.com:octo': 'gho_secret' } })}\n`,
      )
      const signedIn = yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
      assert.deepInclude(signedIn, { state: 'authenticated', method: 'octo' })
      assert.notInclude(JSON.stringify(signedIn), 'gho_secret')
      assert.isTrue((yield* kernel.invoke(accountsEnable, { account: 'copilot-1', verify: true })).enabled, 'verify passes without any login through notrecode')
      yield* fs.writeFileString(config, '{}\n')
      assert.strictEqual((yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })).state, 'unknown', 'a record that names nobody no longer counts')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('an interactive CLI login that did not sign in', () => {
  /** A CLI that refuses the sign-in the way a declined browser flow or an expired device code does: it exits 1. */
  const refuses = 'process.exit(1)'
  /** A CLI that waits for a browser hand-off that never comes: the login's own bound is the only thing that ends it. */
  const waits = 'setInterval(() => {}, 1000)'

  it.live(
    'Copilot login exit 1 cannot mint signed-in status',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: process.execPath, args: ['-e', refuses] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const ran = yield* kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' })
        assert.notStrictEqual(ran.status?.state, 'authenticated', 'an exit that signed nobody in is not a sign-in')
        assert.strictEqual(ran.status?.state, 'unknown', 'a fresh profile stays unknown')
        assert.match(ran.instructions, /accounts\.signIn/, 'the answer names the retry, so the caller is not left at a dead end')
        const after = yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
        assert.strictEqual(after.state, 'unknown', 'nothing was recorded as authenticated')
        assert.strictEqual(after.checkedAt, ran.status?.checkedAt, 'the answer reports the verdict it left behind')
      }),
    spawns,
  )

  it.live(
    'a failed re-login keeps the last good verdict, with the time it was seen',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: { cli: { copilot: { binary: process.execPath, args: ['-e', refuses] } }, probeOnSelect: false },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        // A turn that ran signed in reported a window: the CLI is the authority on a sign-in, and this one worked.
        yield* kernel.invoke(accountsObserveRateLimits, {
          account: 'copilot-1',
          windows: [{ id: 'premium_requests', usedPercent: 20, resetsAt: null, status: 'allowed' }],
        })
        const good = yield* kernel.invoke(accountsStatus, { account: 'copilot-1' })
        assert.strictEqual(good.state, 'authenticated')
        const ran = yield* kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' })
        assert.strictEqual(ran.status?.state, 'authenticated', 'the last known good verdict still stands')
        assert.strictEqual(ran.status?.checkedAt, good.checkedAt, 'kept with the time it was seen, not the failed attempt')
        assert.strictEqual(ran.status?.detail, good.detail, 'a failed retry is neither a sign-in nor a recorded sign-out')
        assert.match(ran.instructions, /accounts\.signIn/)
      }),
    spawns,
  )

  it.live(
    'a login that never finished reports the timeout, which is neither a sign-in nor an exit',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({
          accounts: {
            cli: { copilot: { binary: process.execPath, args: ['-e', waits] } },
            loginTimeoutMs: 500,
            probeOnSelect: false,
          },
        })
        yield* kernel.invoke(accountsAdd, { id: 'copilot-1', kind: 'copilot' })
        const ran = yield* kernel.invoke(accountsSignIn, { account: 'copilot-1', mode: 'interactive' })
        assert.strictEqual(ran.status?.state, 'unknown', 'a sign-in that never finished records nothing')
        assert.match(ran.instructions, /did not finish in time/)
      }),
    spawns,
  )
})

describe('a quota probe that cannot start', () => {
  /**
   * Measured on this machine (2026-11-26): `~/.codex/state_5.sqlite-shm` and `-wal` were directories, so SQLite could
   * not open them and `codex app-server` exited 1 with this line before answering. The read is a failure, not a
   * sign-out, and the hint has to say so: the fix is the CLI's state directory, not accounts.signIn.
   */
  const stateRuntimeError = 'Error: failed to initialize sqlite state runtime under /home/me/.codex: failed to initialize state runtime at /home/me/.codex'

  it.effect("a codex app-server that cannot open its state directory reports the CLI's own reason, not a sign-out", () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const { kernel } = yield* accountsKernel({
        accounts: { cli: fakeCli(where.fakeCli, { 'codex-1': { loggedIn: true, appServerError: stateRuntimeError } }) },
      })
      const account = yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
      const failure = yield* Effect.flip(kernel.invoke(accountsQuota, { account: account.id }))
      assert.strictEqual(failure._tag, 'AccountCliFailure')
      assert.include(failure.message, 'failed to initialize sqlite state runtime', "the CLI's own reason reaches the caller")
      assert.match(failure.hint ?? '', /SQLite state in .*`-shm`/, 'the hint names what to fix')
      assert.notInclude(failure.hint ?? '', 'signed in')
    }),
  )
})

describe('the accounts an active profile declares', () => {
  /**
   * `~/.notrecode/profiles/mine.json` declares the accounts a person expects (`{provider: 'claude', name: 'claude-work'}`).
   * They were documentation only: nothing read the block into the store, so `notre accounts list` answered "no accounts"
   * and no route ever used the ids the profile names.
   */
  const declarations = [
    { provider: 'claude', name: 'claude-work', note: 'Claude Code login' },
    { provider: 'codex', name: 'codex-work' },
    { provider: 'api', name: 'opencode-go-mine', secret: 'secret:OPENCODE_GO_API_KEY' as const },
    { provider: 'not-a-provider', name: 'mystery' },
  ]

  it.effect("become account entries with the ids it names on first use, and never read a login's tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const where = yield* scratch
      // A home with one claude CLI login (a directory; only its existence is checked) and no codex one.
      const home = path.dirname(where.profilesRoot)
      yield* fs.makeDirectory(path.join(home, '.claude'), { recursive: true })
      const { kernel } = yield* accountsKernel({ profile: declarations }).pipe(withEnv({ HOME: home }))
      // The first read is the first use: no explicit declare, the way `notre accounts list` and doctor find them.
      const listed = yield* kernel.invoke(accountsList, {})
      assert.deepStrictEqual(
        listed.map(view => view.account.id),
        ['claude-work', 'codex-work'],
      )
      const adopted = listed.find(view => view.account.id === 'claude-work')?.account
      assert.strictEqual(adopted?.profileDir, path.join(home, '.claude'), "the CLI's own login is adopted, not copied")
      assert.strictEqual(adopted?.kind, 'claude')
      // A note says something about the account; the row is named like one (owner round 37).
      assert.strictEqual(adopted?.displayName, 'Claude work')
      // The second declared codex account has no login to adopt: it gets its own 0700 profile directory to sign in to.
      const fresh = listed.find(view => view.account.id === 'codex-work')?.account
      assert.match(fresh?.profileDir ?? '', /\/profiles\/codex\/codex-work$/)
      const mode = (yield* fs.stat(fresh?.profileDir ?? '')).mode & 0o777
      assert.strictEqual(mode, 0o700)
      // The declarations ai-accounts cannot honour say so, with the command that does (an API key needs its provider).
      const declared = yield* kernel.invoke(accountsDeclare, { declarations })
      assert.deepStrictEqual(declared.present, ['claude-work', 'codex-work'])
      assert.deepStrictEqual(
        declared.manual.map(each => each.account),
        ['opencode-go-mine', 'mystery'],
      )
      assert.match(declared.manual[0]?.command ?? '', /notre accounts add --id opencode-go-mine --kind api --provider <models provider>/)
      assert.match(declared.manual[0]?.reason ?? '', /models provider/)
      assert.match(declared.manual[1]?.reason ?? '', /not one of claude, codex, opencode, copilot, vibe, antigravity, api/)
      // A second call creates nothing: every declaration is already an entry.
      assert.lengthOf((yield* kernel.invoke(accountsDeclare, { declarations })).created, 0)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a removed account stays removed at the next start, and its CLI login is not taken under another name', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const where = yield* scratch
      const home = path.dirname(where.profilesRoot)
      yield* fs.makeDirectory(path.join(home, '.claude'), { recursive: true })
      const mine = [{ provider: 'claude', name: 'claude-work' }]
      yield* Effect.gen(function* () {
        const { kernel } = yield* accountsKernel({ profile: mine })
        assert.lengthOf(yield* kernel.invoke(accountsList, {}), 1)
        yield* kernel.invoke(accountsRemove, { account: 'claude-work', confirm: true })
        const ids = ['claude-work', 'never-added']
        assert.deepStrictEqual(yield* kernel.invoke(accountsRemoved, { ids }), [{ id: 'claude-work', removedAt: yield* Clock.currentTimeMillis }])
        assert.deepStrictEqual(yield* kernel.invoke(accountsRemoved, { ids: ['never-added'] }), [])
        // What every new process does with the active profile on its first read.
        const again = yield* kernel.invoke(accountsDeclare, { declarations: mine })
        assert.deepStrictEqual([again.created, again.removed, again.manual], [[], ['claude-work'], []])
        assert.lengthOf(yield* kernel.invoke(accountsList, {}), 0)
        const renamed = yield* kernel.invoke(accountsDeclare, { declarations: [{ provider: 'claude', name: 'claude-other' }] })
        assert.notStrictEqual(renamed.created[0]?.profileDir, path.join(home, '.claude'))
        // Adding it by hand is the person changing their mind: the declaration finds it again.
        yield* kernel.invoke(accountsAdd, { id: 'claude-work', kind: 'claude' })
        const back = yield* kernel.invoke(accountsDeclare, { declarations: mine })
        assert.deepStrictEqual([back.present, back.removed], [['claude-work'], []])
        assert.deepStrictEqual(yield* kernel.invoke(accountsRemoved, { ids }), [])
      }).pipe(withEnv({ HOME: home }))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('when a sign-in ends', () => {
  const endsAt = Date.UTC(2026, 11, 27, 1, 25, 14)

  it.live('status carries the date from the one check it already runs, and a turn keeps it; a CLI without a date is unknown', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const where = yield* scratch
      const spawnLog = `${where.profilesRoot}.spawns`
      const { kernel } = yield* accountsKernel({
        accounts: {
          cli: fakeCli(where.fakeCli, {
            'cc-1': { loggedIn: true, loginExpiresAt: new Date(endsAt + 400 * 86_400_000).toISOString(), spawnLog },
            'codex-1': { loggedIn: true },
          }),
        },
      })
      yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
      yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
      const status = yield* kernel.invoke(accountsStatus, { account: 'cc-1' })
      assert.strictEqual(status.signInEndsAt, endsAt + 400 * 86_400_000)
      assert.deepStrictEqual((yield* fs.readFileString(spawnLog)).trim().split('\n'), ['auth status --json'])
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-1',
        windows: [{ id: 'five_hour', usedPercent: 10, resetsAt: null, status: 'allowed' }],
      })
      const listed = (yield* kernel.invoke(accountsList, {})).find(each => each.account.id === 'cc-1')
      assert.strictEqual(listed?.auth?.signInEndsAt, endsAt + 400 * 86_400_000, 'a turn that reports its limits keeps the date')
      assert.strictEqual((yield* kernel.invoke(accountsStatus, { account: 'codex-1' })).signInEndsAt, null)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('an account that is only read for its usage gets its date and its warning, and the CLI is asked for it once', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const where = yield* scratch
      const spawnLog = `${where.profilesRoot}.spawns`
      const asked = Effect.map(fs.readFileString(spawnLog), text => text.split('\n').filter(line => line.startsWith('auth status')).length)
      const owner = { id: 'owner', kind: 'human' } as const
      const now = yield* Clock.currentTimeMillis
      const soon = now + 2 * 86_400_000
      const { kernel } = yield* accountsKernel({
        plugins: [threadsPlugin, runsPlugin(), makeInboxPlugin({ notificationOwner: owner, notificationKinds: signInEndNotificationKinds })],
        accounts: {
          // Every usage reading is stale at once, and each one proves the sign-in before its own check falls due.
          quotaTtlMs: 1,
          cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, fiveHour: 10, sevenDay: 10, loginExpiresAt: new Date(soon).toISOString(), spawnLog } }),
        },
      })
      const account = yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
      // Proven by a turn, as on an account that works: no status check is due for the next five minutes.
      yield* kernel.invoke(accountsObserveRateLimits, { account: 'cc-1', windows: [{ id: 'five_hour', usedPercent: 10, resetsAt: null, status: 'allowed' }] })
      const [view] = yield* kernel.invoke(accountsRefresh, {})
      assert.strictEqual(view?.quota?.state, 'known')
      assert.strictEqual(view?.auth?.signInEndsAt, soon)
      const state = { auth: view?.auth ?? null, quota: null, exhaustedUntil: null, exhaustedReason: null, lastUsedAt: now }
      const store = {
        list: () => Effect.succeed([{ account, profileOwned: true }]),
        states: () => Effect.succeed(new Map([[account.id, state]])),
      }
      yield* signInEndNotices({ store, timeZone: 'Europe/Paris' }).pipe(Effect.provideService(Kernel, kernel))
      const { items } = yield* kernel.invoke(inboxList, { status: 'all' }).pipe(withInvocation({ participant: owner, scope: {}, correlationId: 'sign-in-end' }))
      const [warning] = items.filter(item => item.notification?.kind === signInEndKind.id)
      assert.include(warning?.title, 'will be signed out by')
      yield* kernel.invoke(accountsRefresh, {})
      assert.strictEqual(yield* asked, 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a CLI that answers without a date is not asked again at the next usage read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const where = yield* scratch
      const spawnLog = `${where.profilesRoot}.spawns`
      const { kernel } = yield* accountsKernel({
        accounts: { quotaTtlMs: 1, cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, fiveHour: 10, sevenDay: 10, spawnLog } }) },
      })
      yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
      yield* kernel.invoke(accountsRefresh, {})
      const [view] = yield* kernel.invoke(accountsRefresh, {})
      assert.isNull(view?.auth?.signInEndsAt)
      const asked = (yield* fs.readFileString(spawnLog)).split('\n').filter(line => line.startsWith('auth status'))
      assert.lengthOf(asked, 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a date that has passed while turns still run belongs to an earlier sign-in and is dropped', () =>
    Effect.gen(function* () {
      const where = yield* scratch
      const { kernel } = yield* accountsKernel({
        accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, loginExpiresAt: '2020-01-01T00:00:00.000Z' } }) },
      })
      yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
      assert.strictEqual((yield* kernel.invoke(accountsStatus, { account: 'cc-1' })).signInEndsAt, Date.UTC(2020, 0, 1))
      yield* kernel.invoke(accountsObserveRateLimits, {
        account: 'cc-1',
        windows: [{ id: 'five_hour', usedPercent: 10, resetsAt: null, status: 'allowed' }],
      })
      const auth = (yield* kernel.invoke(accountsList, {}))[0]?.auth
      assert.strictEqual(auth?.state, 'authenticated')
      assert.isUndefined(auth?.signInEndsAt)
    }),
  )
})

describe('a probe of an official CLI that never answers', () => {
  /**
   * Measured by the user (2026-11-26): right after `codex login` created the account's profile, `notre accounts status
   * codex-work` hung past a 120 s timeout. A read of a CLI may not hold a command: it is bounded, and what it could not
   * learn is `unknown` with what to run by hand. `it.live`: the bound is a real-clock one (the effect tests above run on
   * the test clock, where a timeout cannot elapse).
   */
  const hanging = (where: { readonly fakeCli: string }) => fakeCli(where.fakeCli, { 'codex-1': { loggedIn: true, hangMs: 60_000 } })

  it.live(
    'status answers unknown within the probe bound instead of hanging, and says what to run',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({ accounts: { cli: hanging(where), probeTimeoutMs: 200 } })
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const status = yield* kernel.invoke(accountsStatus, { account: 'codex-1' })
        assert.strictEqual(status.state, 'unknown')
        assert.match(status.detail, /did not answer within/)
        assert.match(status.detail, /login status/, 'the detail names the command to run by hand')
      }),
    // A real child process and a real clock: 10 s covers a loaded runner, where the bound is 200 ms.
    10_000,
  )

  it.live(
    'quota answers unknown with the reason instead of failing or hanging',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({ accounts: { cli: hanging(where), probeTimeoutMs: 200, quotaReadTimeoutMs: 200 } })
        yield* kernel.invoke(accountsAdd, { id: 'codex-1', kind: 'codex' })
        const quota = yield* kernel.invoke(accountsQuota, { account: 'codex-1' })
        assert.strictEqual(quota.state, 'unknown')
        assert.match(quota.reason ?? '', /did not answer/)
      }),
    // A real child process and a real clock: 10 s covers a loaded runner, where the bound is 200 ms.
    10_000,
  )

  // Owner 2026-12-11: at load 35–49 `claude`'s usage request took 9.5–15 s, so a quota read bounded like a status probe
  // (5 s) left every reading unknown and turns ran on a quota nobody had read. No turn waits on a quota read.
  it.live(
    'a quota read waits past the status probe bound for a slow but healthy CLI',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, usageDelayMs: 600 } }), probeTimeoutMs: 200, quotaReadTimeoutMs: 5_000 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        const quota = yield* kernel.invoke(accountsQuota, { account: 'cc-1' })
        assert.strictEqual(quota.state, 'known', quota.reason ?? '')
      }),
    10_000,
  )

  // Owner 2026-12-11: a quota check that missed its 5 s replaced the last good reading with `unknown`, and every strict
  // turn was refused until that remembered timeout expired.
  it.live(
    'a read that times out keeps the reading the last turn reported, and a strict lease still runs on it',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, usageDelayMs: 60_000 } }), probeTimeoutMs: 200, quotaReadTimeoutMs: 200 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        yield* kernel.invoke(agentExternalRateLimits, {
          agent: 'claude-code',
          threadId: 't1',
          account: 'cc-1',
          windows: [{ id: 'five_hour', usedPercent: 42, resetsAt: 4_102_444_800_000, status: 'allowed' }],
        })
        const quota = yield* kernel.invoke(accountsQuota, { account: 'cc-1' })
        assert.strictEqual(quota.state, 'known')
        assert.deepStrictEqual(
          quota.windows.map(window => window.usedPercent),
          [42],
        )
        const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], strictQuota: true })
        assert.strictEqual(lease.account, 'cc-1')
      }),
    10_000,
  )

  // Owner 2026-12-17: Claude Code answered `rate_limits_available: true, rate_limits: null` when its own usage read
  // failed, and the in-use account's card said "no plan usage for this login" over the windows read a minute before.
  it.live(
    'a usage reply that names no windows keeps the last known reading instead of calling the plan window-less',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, usageMissing: true } }), probeTimeoutMs: 2_000 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        yield* kernel.invoke(agentExternalRateLimits, {
          agent: 'claude-code',
          threadId: 't1',
          account: 'cc-1',
          windows: [{ id: 'seven_day', usedPercent: 73, resetsAt: 4_102_444_800_000, status: 'allowed' }],
        })
        const quota = yield* kernel.invoke(accountsQuota, { account: 'cc-1' })
        assert.strictEqual(quota.state, 'known')
        assert.deepStrictEqual(
          quota.windows.map(window => [window.id, window.usedPercent]),
          [['seven_day', 73]],
        )
      }),
    10_000,
  )

  // Owner 2026-12-11, :7340 at load 40–60: every Claude turn on a picked account was refused with "quota unknown: claude
  // did not answer within 5s". Unknown is not absent, and a turn never waits on a quota read: admission decides on what
  // is recorded, the stale reads run in the background after the turn starts, and the CLI refuses a plan really spent.
  it.live(
    'a strict turn on a picked, never-read account whose CLI answers only after 6 s runs as unknown and spawns no CLI',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const spawnLog = `${where.profilesRoot}.spawns`
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, usageDelayMs: 6_000, spawnLog } }), admissionRefreshDelayMs: 60_000 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        const lease = yield* kernel.invoke(agentExternalAccount, {
          agent: 'claude-code',
          threadId: 't1',
          exclude: [],
          strictQuota: true,
          requiredAccount: 'cc-1',
        })
        assert.deepInclude(lease, { account: 'cc-1', quota: 'unknown' })
        const fs = yield* FileSystem.FileSystem
        assert.isFalse(yield* fs.exists(spawnLog), 'admission started no CLI process')
        yield* kernel.invoke(accountsStatus, { account: 'cc-1' })
        assert.isTrue(yield* fs.exists(spawnLog), 'the spawn log counts: a status read starts the fake CLI')
      }).pipe(Effect.provide(NodeServices.layer)),
    // A real child process would be slow; the claim is that none starts, so the bound only covers a loaded runner.
    10_000,
  )

  it.live(
    'the stale readings a turn was admitted on are re-read in the background once it started',
    () =>
      Effect.gen(function* () {
        const where = yield* scratch
        const { kernel } = yield* accountsKernel({
          accounts: { cli: fakeCli(where.fakeCli, { 'cc-1': { loggedIn: true, fiveHour: 30 } }), admissionRefreshDelayMs: 1 },
        })
        yield* kernel.invoke(accountsAdd, { id: 'cc-1', kind: 'claude' })
        const lease = yield* kernel.invoke(agentExternalAccount, { agent: 'claude-code', threadId: 't1', exclude: [], strictQuota: true })
        assert.deepInclude(lease, { account: 'cc-1', quota: 'unknown' })
        // The background read lands in the store: the next read of the account shows the CLI's own answer.
        const read = yield* kernel.invoke(accountsList, { kind: 'claude' }).pipe(
          Effect.map(views => views[0]?.quota?.state ?? null),
          Effect.repeat({ until: state => state === 'known', schedule: Schedule.spaced('50 millis') }),
          Effect.timeoutOption('8 seconds'),
        )
        assert.deepStrictEqual(read, Option.some('known'), 'the background refresh recorded the quota')
      }),
    // Real child processes on a real clock; the repeat waits on the store, the bound covers a loaded runner.
    10_000,
  )
})
