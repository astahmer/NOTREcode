import * as NodeServices from '@effect/platform-node/NodeServices'
import { type AccountView, accountsList, accountsOperations, accountsRefresh, accountsStatus, aiAccountsPlugin, type AuthStatus } from '@notrecode/ai-accounts'
import { assert, describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Ref, type Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { atScratch, frameMatching } from './screen-frames.ts'

/**
 * The Accounts screen (`plans/work/ui-parity.md` T2.3): every AI account with its signed-in state and plan quota, `s` for the
 * one account's sign-in detail, `r` to re-read the quota, `l` for the command that signs one in, and `a` to adopt the CLI
 * logins already on this machine. Nothing is mocked: the first test adds real accounts through the real ai-accounts plugin
 * and reads `accounts.list` back (`accounts.login` in instructions mode only asks for the command, so it never runs a
 * CLI); the second implements the same real contracts over a held list, so the two readings the screen acts on are the
 * CLI's answer as a person would see it, without this machine's own logins deciding the test.
 */

const snapshot = (name: string, seen: Seen, text = seen.text) =>
  Effect.promise(() => expect(text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'

const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'accounts' ? seen.model.overlay : undefined)
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

/** A real clock: the TUI's own frames are the signal a wait needs, so a timer here only ever bounds a failure. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

/** One enabled Claude subscription nobody has read yet: what `/accounts` shows before the first check. */
const claudeMax: AccountView = {
  account: {
    id: 'claude-max',
    kind: 'claude',
    displayName: 'Claude Max',
    host: 'local',
    profileDir: '/profiles/claude/claude-max',
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: 1_700_000_000_000,
  },
  auth: null,
  readDueAt: null,
  quota: null,
}

/** What the CLI answers when asked whether that account is signed in. */
const signedIn: AuthStatus = {
  account: 'claude-max',
  state: 'authenticated',
  method: 'claude.ai',
  detail: 'Signed in to claude.ai with the Max plan.',
  checkedAt: 1_700_000_100_000,
}

/** The same account once `accounts.refresh` re-read it: the sign-in and the fullest plan window's reading. */
const refreshed: AccountView = {
  ...claudeMax,
  auth: signedIn,
  readDueAt: null,
  quota: {
    account: 'claude-max',
    state: 'known',
    windows: [{ id: 'five_hour', label: '5 hours', kind: 'session', usedPercent: 58, resetsAt: null, windowMinutes: 300 }],
    extraUsage: null,
    exhausted: false,
    exhaustedUntil: null,
    remainingPercent: 42,
    reason: null,
    checkedAt: 1_700_000_200_000,
  },
}

/**
 * The ai-accounts operations the screen acts on, over one held list: `accounts.status` answers the sign-in,
 * `accounts.refresh` re-reads it into the list that `accounts.list` (and so the screen's reload) then reads back, exactly
 * as the real plugin records a reading. Every call the terminal really sent is kept, so the test asserts the input the
 * screen built from the highlighted row rather than only what the frame happens to show.
 */
const accountsFixture = (calls: Ref.Ref<ReadonlyArray<Call>>, held: Ref.Ref<ReadonlyArray<AccountView>>) => {
  const record = (operation: string) => (input: Schema.Json) => Ref.update(calls, all => [...all, { operation, input }])
  return definePlugin({
    id: 'accounts-fixture',
    version: '0.1.0',
    operations: accountsOperations,
    setup: Effect.succeed([
      contribute(accountsList).impl({
        name: 'accounts-fixture',
        run: input => Effect.andThen(record('accounts.list')(input), Ref.get(held)),
      }),
      contribute(accountsStatus).impl({
        name: 'accounts-fixture',
        run: input => Effect.andThen(record('accounts.status')(input), Effect.succeed(signedIn)),
      }),
      contribute(accountsRefresh).impl({
        name: 'accounts-fixture',
        run: input => Effect.andThen(record('accounts.refresh')(input), Effect.andThen(Ref.set(held, [refreshed]), Effect.succeed([refreshed]))),
      }),
    ]),
  })
}

describe('the accounts screen', () => {
  live(
    'lists the accounts with their signed-in state and quota, shows the login command to copy, and adopts the logins found',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        // The profiles root, removed after the connection closes (its finalizer runs last). The login line prints it and
        // its length depends on TMPDIR, so the snapshot folds it to `<scratch>`.
        const profilesRoot = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-tui-accounts-profiles-' })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          // The plugin owns the account store; the runtime does not load it, so the test boots it as a person would have.
          plugins: [aiAccountsPlugin({ profilesRoot })],
        })
        yield* Effect.addFinalizer(() => connection.close)
        yield* connection.invokeEncoded('accounts.add', { id: 'claude-max', kind: 'claude', displayName: 'Claude Max' })
        yield* connection.invokeEncoded('accounts.add', { id: 'codex-pro', kind: 'codex', displayName: 'Codex Pro', enabled: false })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/accounts')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the account rows')
        assert.include(opened.text, 'Accounts · enabled · 2', 'the title names the group Tab is in and the row count')
        assert.include(opened.text, '› ? Claude Max', 'an account nobody checked yet reads unknown')
        assert.include(opened.text, 'claude · status not checked · quota not read')
        assert.include(opened.text, '○ Codex Pro', 'a disabled account reads hollow')
        assert.include(opened.text, 'codex · disabled · quota not read', 'a disabled account says so instead of its auth state')
        assert.include(opened.text, '[s] Status  [r] Refresh  [l] Login  [a] Adopt logins twice  [esc] close')
        yield* snapshot('accounts', opened)

        // `l` shows the provider CLI line to copy, inside this account's own profile. The result view wraps it, so the
        // assertion reads the whole line back from the frame before the wrap.
        yield* term.type('l')
        const login = yield* frameMatching(frames, seen => shows(seen, 'paste this line:'), 'the login instructions')
        const folded = atScratch(login, profilesRoot)
        const line = folded.replaceAll('│', ' ').replaceAll('\n', ' ').replace(/\s+/gu, ' ')
        assert.include(line, 'CLAUDE_CONFIG_DIR=<scratch>/claude/claude-max claude auth login')
        assert.include(login.text, 'claude-max · local')
        assert.include(login.text, 'accounts.status', 'the instructions name the next step')
        yield* snapshot('accounts-login', login, folded)

        // Esc back to the screen, then `a` twice: adopting runs a real detection of the CLIs on this machine and answers
        // with what it added, so the text is asserted, not snapshotted (this machine's logins are not the test's).
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.type('a')
        const armed = yield* frameMatching(frames, seen => screenOf(seen)?.confirming?.action === 'a', 'the armed adopt')
        assert.include(armed.text, 'press a again to run it')
        yield* term.type('a')
        const adopted = yield* frameMatching(frames, seen => shows(seen, 'adopted ·'), 'the adopt result')
        assert.include(adopted.text, 'accounts.adopt')
        assert.notInclude(adopted.text, 'failed')

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the ai-accounts plugin, then probes the CLI logins on this machine: about 3 s here.
    30_000,
  )
})

describe('the accounts screen’s status and refresh keys', () => {
  live(
    'checks the sign-in of the highlighted account on `s`, then re-reads its quota on `r` and shows the new reading',
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const held = yield* Ref.make<ReadonlyArray<AccountView>>([claudeMax])
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false } } } })
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          plugins: [accountsFixture(calls, held)],
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/accounts')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the account rows')
        assert.include(opened.text, '? Claude Max', 'nobody has asked this account’s CLI yet')
        assert.include(opened.text, 'claude · status not checked · quota not read')
        assert.include(opened.text, '[s] Status  [r] Refresh  [l] Login  [a] Adopt logins twice  [esc] close')
        assert.deepStrictEqual(yield* Ref.get(calls), [{ operation: 'accounts.list', input: {} }])

        // `s` asks the highlighted row's CLI whether it is signed in: the detail view names the method and what to do next.
        yield* term.type('s')
        const status = yield* frameMatching(frames, seen => shows(seen, 'Signed in to claude.ai'), 'the status detail')
        assert.include(status.text, 'accounts.status')
        assert.include(status.text, 'claude-max · signed in · claude.ai', 'the detail names the account, its state and method')
        yield* snapshot('accounts-status', status)
        const afterStatus = yield* Ref.get(calls)
        assert.deepStrictEqual(afterStatus.at(-1), { operation: 'accounts.status', input: { account: 'claude-max' } })

        // `r` re-reads the quota through the CLIs, then reloads the rows: the reading the screen now shows is the new one.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.type('r')
        const reread = yield* frameMatching(frames, seen => inScreen(seen) && seen.text.includes('42% left'), 'the new quota reading')
        assert.include(reread.text, '✓ Claude Max', 'the status the refresh recorded reads back')
        assert.include(reread.text, 'claude · signed in · 42% left')
        const rereadCalls = yield* Ref.get(calls)
        assert.deepStrictEqual(rereadCalls.at(-2), { operation: 'accounts.refresh', input: {} })
        assert.strictEqual(rereadCalls.at(-1)?.operation, 'accounts.list', 'the rows are re-read from the store after the refresh')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // The same runtime boot as the first test, with no CLI probed at all: about 2 s here.
    30_000,
  )
})
