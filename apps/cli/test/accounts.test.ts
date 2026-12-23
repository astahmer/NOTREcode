import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A home profile that declares the accounts a person expects, the shape `~/.notrecode/profiles/mine.json` uses. */
const declareInProfile = (dirs: Scratch, accounts: ReadonlyArray<{ provider: string; name: string }>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(dirs.home, 'profiles'), { recursive: true })
    yield* fs.writeFileString(
      path.join(dirs.home, 'profiles', 'mine.json'),
      JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'mine', accounts }),
    )
    // What `notre profiles use mine` writes: the profile has to be the active one for its declarations to apply.
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ profile: { default: 'mine' } }))
  })

describe('accounts a profile declares', () => {
  live('status, quota, detect and adopt read as text unless JSON is requested', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const accounts = (...args: Array<string>) => runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', ...args] })
      yield* accounts('add', '--kind', 'api', '--provider', 'openai', '--secret', 'secret:NOT_SET', '--id', 'sample')
      for (const args of [['status', 'sample'], ['quota', 'sample'], ['detect'], ['adopt']]) {
        const result = yield* accounts(...args)
        assert.isTrue(result.success, result.output)
        assert.match(result.stdout, args.length === 2 ? /^sample\s+\w/u : /^no /u)
        assert.match((yield* accounts(...args, '--json')).stdout, /^\{/u)
      }
    }),
  )

  live(
    '`notre accounts list` shows the secret reference an account is attached to, never its value',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A value distinctive enough that any leak of it into a listing is unmistakable.
        const value = 'fixture-token-never-print-me'
        const env = { NOTRECODE_SECRET_OPENCODE_GO_KEY: value }
        const added = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['accounts', 'add', '--kind', 'api', '--provider', 'opencode-go', '--secret', 'secret:OPENCODE_GO_KEY', '--id', 'mine'],
          env,
        })
        assert.isTrue(added.success, added.output)
        assert.notInclude(added.output, value)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'list'], env })
        assert.isTrue(listed.success, listed.output)
        // The table names the account and its state; the credential is not a column at all.
        assert.match(listed.stdout, /^mine\s+api\s+local\s+on\b/mu)
        assert.notInclude(listed.output, value, 'the resolved credential value is never printed')
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'list', '--json'], env })
        assert.isTrue(json.success, json.output)
        // JSON carries the attachment as the reference it is, so a reader can see what it points at without the value.
        assert.include(json.stdout, 'secret:OPENCODE_GO_KEY')
        assert.notInclude(json.output, value, 'the resolved credential value is never printed')
      }),
    // Three CLI boots on a fresh home (SQLite, the accounts plugin): 30 s covers a loaded runner.
    30_000,
  )

  live(
    '`notre accounts list` shows them under the ids the profile names, in their own CLI profiles',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* declareInProfile(dirs, [
          { provider: 'claude', name: 'claude-work' },
          { provider: 'codex', name: 'codex-work' },
        ])
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'list'] })
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'claude-work')
        assert.include(listed.stdout, 'codex-work')
        // A declared account with no login on this machine gets its own profile directory, never a copied credential.
        const path = yield* Path.Path
        const profiles = path.join(dirs.home, 'ai-accounts', 'profiles', 'codex', 'codex-work')
        const fs = yield* FileSystem.FileSystem
        assert.isTrue(yield* fs.exists(profiles))
        const info = yield* fs.stat(profiles)
        assert.strictEqual(info.mode & 0o777, 0o700)
      }),
    // Two CLI boots on a fresh home (SQLite, the accounts plugin): 20 s covers a loaded runner.
    20_000,
  )
})

describe('notre accounts merge-homes', () => {
  // QA rerun 2026-12-12 N5: without --yes it printed the raw JSON preview and failed "destructive and needs a confirmation".
  live(
    'previews as text and exits 0 without --yes: the preview is the answer, nothing changes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const preview = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'merge-homes'] })
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, 'every CLI home is one account')
        assert.notInclude(preview.output, '"groups"')
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'merge-homes', '--json'] })
        assert.isTrue(json.success, json.output)
        assert.include(json.stdout, '"applied": false')
      }),
    // Two CLI boots on a fresh home.
    30_000,
  )
})

describe('notre accounts list', () => {
  live('prints a table, not JSON (dogfooding F19)', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['accounts', 'list'] })
      assert.isTrue(listed.success, listed.output)
      assert.include(listed.stdout, 'no accounts; `notre setup` adopts the CLI logins it finds')
      assert.notInclude(listed.stdout, '[]')
    }),
  )
})
