import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { accountsAdd, accountsAdopt, accountsDetect, accountsList, accountsSignIn, accountsRemove } from '../src/contracts.ts'
import { accountsKernel, sentinel, withEnv } from './harness.ts'

/** A temp HOME holding the profile directories the official CLIs create, with a token file no output may echo. */
const fakeHome = (layout: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-' })
    for (const directory of layout) {
      yield* fs.makeDirectory(path.join(home, directory), { recursive: true })
      yield* fs.writeFileString(path.join(home, directory, '.credentials.json'), JSON.stringify({ token: sentinel }))
    }

    return home
  }).pipe(Effect.provide(NodeServices.layer))

describe('accounts.detect and accounts.adopt', () => {
  it.effect('finds the default CLI profiles in HOME, adopts them once, and runs the CLI on its own profile', () =>
    Effect.gen(function* () {
      const home = yield* fakeHome(['.claude', '.codex', '.local/share/opencode', '.vibe'])
      yield* Effect.gen(function* () {
        const { kernel } = yield* accountsKernel()
        const detected = yield* kernel.invoke(accountsDetect, {})
        assert.deepStrictEqual(
          detected.logins.map(login => [login.kind, login.profileDir, login.adoptable, login.account]),
          [
            ['claude', `${home}/.claude`, true, null],
            ['codex', `${home}/.codex`, true, null],
            ['opencode', `${home}/.local/share/opencode`, true, null],
            ['vibe', `${home}/.vibe`, true, null],
          ],
        )
        assert.deepInclude(detected, { pending: 4, settled: false })

        const result = yield* kernel.invoke(accountsAdopt, { kinds: ['claude', 'codex', 'opencode', 'vibe'] })
        assert.deepStrictEqual(
          result.adopted.map(account => [account.id, account.kind, account.profileDir, account.labels]),
          [
            ['claude-default', 'claude', `${home}/.claude`, ['adopted']],
            ['codex-default', 'codex', `${home}/.codex`, ['adopted']],
            ['opencode-default', 'opencode', `${home}/.local/share/opencode`, ['adopted']],
            ['vibe-default', 'vibe', `${home}/.vibe`, ['adopted']],
          ],
        )
        const after = yield* kernel.invoke(accountsDetect, {})
        assert.deepInclude(after, { pending: 0, settled: true })
        assert.deepStrictEqual(
          after.logins.map(login => login.account),
          ['claude-default', 'codex-default', 'opencode-default', 'vibe-default'],
        )
        // Adopting again adds nothing: every login already has its account.
        assert.deepStrictEqual((yield* kernel.invoke(accountsAdopt, {})).adopted, [])
        assert.lengthOf(yield* kernel.invoke(accountsList, {}), 4)

        // The default profile keeps the CLI's own home: no CLAUDE_CONFIG_DIR (the keychain entry is keyed by it) or
        // XDG override, but an inherited API key is still removed so it cannot bill instead of the login.
        const claude = yield* kernel.invoke(accountsSignIn, { account: 'claude-default' })
        assert.notProperty(claude.environment, 'CLAUDE_CONFIG_DIR')
        // It unsets an inherited CLAUDE_CONFIG_DIR instead (a server started from a Claude Code session inherits that session's).
        assert.include(claude.shell, '-u CLAUDE_CONFIG_DIR')
        assert.include(claude.shell, '-u ANTHROPIC_API_KEY')
        const opencode = yield* kernel.invoke(accountsSignIn, { account: 'opencode-default' })
        assert.deepStrictEqual(opencode.environment, {})
        const vibe = yield* kernel.invoke(accountsSignIn, { account: 'vibe-default' })
        // The sign-in turns the OIDC flag on and drops an inherited API key, also in the default profile, so the adopted
        // login bills Vibe & Studio (f538d6ca7: the driver's loginEnvironment rides on every accounts.signIn).
        assert.deepStrictEqual(vibe.environment, { VIBE_HOME: `${home}/.vibe`, VIBE_CLI_OIDC_ENABLED: '1' })
        assert.include(vibe.shell, '-u MISTRAL_API_KEY')
        assert.include(vibe.shell, '--setup')
        // A private profile still moves the home.
        const owned = yield* kernel.invoke(accountsAdd, { kind: 'claude' })
        assert.strictEqual((yield* kernel.invoke(accountsSignIn, { account: owned.id })).environment['CLAUDE_CONFIG_DIR'], owned.profileDir)

        // Removing an adopted account never deletes the CLI's profile.
        assert.isFalse((yield* kernel.invoke(accountsRemove, { account: 'claude-default', confirm: true, deleteProfile: true })).profileDeleted)
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(`${home}/.claude`))
        assert.notInclude(JSON.stringify([detected, result, after, claude, opencode]), sentinel, 'no token file is ever read')
        // The fixture lays OpenCode out unix-style, so the test names the data directory: on macOS's own layout the
        // resolver would look under Application Support instead, which is what the resolver's own test proves.
      }).pipe(withEnv({ HOME: home, XDG_DATA_HOME: `${home}/.local/share` }), Effect.provide(NodeServices.layer))
    }),
  )

  it.effect('honors the variables that move a profile; the gh copilot extension is reported, not adopted', () =>
    Effect.gen(function* () {
      const home = yield* fakeHome(['work-codex', '.local/share/gh/extensions/gh-copilot'])
      yield* Effect.gen(function* () {
        const { kernel } = yield* accountsKernel()
        const detected = yield* kernel.invoke(accountsDetect, {})
        assert.deepStrictEqual(
          detected.logins.map(login => [login.kind, login.profileDir, login.adoptable]),
          [
            ['codex', `${home}/work-codex`, true],
            ['copilot', `${home}/.local/share/gh/extensions/gh-copilot`, false],
          ],
        )
        assert.include(detected.logins[1]?.hint, 'install `copilot`')
        const result = yield* kernel.invoke(accountsAdopt, {})
        assert.deepStrictEqual(
          result.adopted.map(account => account.id),
          ['codex-default'],
        )
        assert.deepStrictEqual(
          result.skipped.map(entry => entry.profileDir),
          [`${home}/.local/share/gh/extensions/gh-copilot`],
        )
        assert.isTrue((yield* kernel.invoke(accountsDetect, {})).settled, 'an unadoptable login never keeps setup pending')
      }).pipe(withEnv({ HOME: home, CODEX_HOME: `${home}/work-codex`, XDG_DATA_HOME: `${home}/.local/share` }), Effect.provide(NodeServices.layer))
    }),
  )

  it.effect('a Copilot folder that records no signed-in user is never adopted; one that names a user is', () =>
    Effect.gen(function* () {
      const home = yield* fakeHome(['.copilot'])
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { kernel } = yield* accountsKernel()
        const signedOut = yield* kernel.invoke(accountsDetect, {})
        assert.deepStrictEqual(
          signedOut.logins.map(login => [login.kind, login.adoptable]),
          [['copilot', false]],
        )
        assert.include(signedOut.logins[0]?.hint, 'signed out')
        assert.deepStrictEqual((yield* kernel.invoke(accountsAdopt, {})).adopted, [])
        assert.lengthOf(yield* kernel.invoke(accountsList, {}), 0)

        yield* fs.writeFileString(`${home}/.copilot/config.json`, JSON.stringify({ lastLoggedInUser: { host: 'https://github.com', login: 'octocat' } }))
        assert.deepStrictEqual(
          (yield* kernel.invoke(accountsAdopt, {})).adopted.map(account => account.id),
          ['copilot-default'],
        )
      }).pipe(withEnv({ HOME: home }), Effect.provide(NodeServices.layer))
    }),
  )

  it.effect('an empty HOME detects nothing and is settled', () =>
    Effect.gen(function* () {
      const home = yield* fakeHome([])
      yield* Effect.gen(function* () {
        const { kernel } = yield* accountsKernel()
        assert.deepStrictEqual(yield* kernel.invoke(accountsDetect, {}), { logins: [], pending: 0, adopted: 0, settled: true })
      }).pipe(withEnv({ HOME: home }), Effect.provide(NodeServices.layer))
    }),
  )

  it.effect("an antigravity account is this machine's agy profile, run on the person's own home; a second one is refused", () =>
    Effect.gen(function* () {
      const home = yield* fakeHome([])
      yield* Effect.gen(function* () {
        const { kernel } = yield* accountsKernel()
        // agy keeps its sign-in in the OS keychain, so a private profile could not hold a login of its own.
        const added = yield* kernel.invoke(accountsAdd, { kind: 'antigravity' })
        assert.strictEqual(added.profileDir, `${home}/.gemini/antigravity-cli`)
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(`${home}/.gemini/antigravity-cli`))
        const login = yield* kernel.invoke(accountsSignIn, { account: added.id })
        assert.deepStrictEqual(login.environment, {})
        assert.notInclude(login.shell, 'HOME=')
        const second = yield* Effect.flip(kernel.invoke(accountsAdd, { kind: 'antigravity' }))
        assert.strictEqual(second._tag, 'AccountExists')
        assert.strictEqual(second._tag === 'AccountExists' ? second.account : '', added.id)
        assert.isFalse((yield* kernel.invoke(accountsRemove, { account: added.id, confirm: true, deleteProfile: true })).profileDeleted)
      }).pipe(withEnv({ HOME: home }), Effect.provide(NodeServices.layer))
    }),
  )
})
