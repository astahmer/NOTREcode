import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path, Ref, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { captureProcess } from '@notrecode/kernel/bounded-output'

/**
 * `tooling/land-queue/delete-landed.ts` is the queue's post-push hook against a scratch bare origin: a landed line's
 * branch and its autofix-*, agent-imp-* and relay-autofix-* companions go, another line's branches and main stay, a
 * missing one is no error, and with DELETE_LANDED_JJ_REPO the same names' local bookmarks are forgotten once origin
 * no longer has them.
 */

const script = new URL('../delete-landed.ts', import.meta.url).pathname

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

interface Captured {
  readonly ok: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delete-landed-' })
  const origin = path.join(root, 'origin.git')
  const seed = path.join(root, 'seed')
  const config = path.join(root, 'jj-config.toml')
  yield* fs.writeFileString(config, '')
  const env = {
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    JJ_USER: 't',
    JJ_EMAIL: 't@t',
    JJ_CONFIG: config,
  }
  const command = (input: {
    readonly cwd: string
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly env?: Readonly<Record<string, string>> | undefined
  }): Effect.Effect<Captured, never, ChildProcessSpawner.ChildProcessSpawner> =>
    captureProcess({
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: { ...env, ...input.env },
      timeout: '60 seconds',
      maxBytes: 1024 * 1024,
    }).pipe(
      Effect.map(value => ({
        ok: value.exitCode === 0,
        exitCode: value.exitCode ?? -1,
        stdout: value.stdout,
        stderr: value.stderr,
      })),
      Effect.orElseSucceed(() => ({ ok: false, exitCode: -1, stdout: '', stderr: '' })),
    )
  const git = (cwd: string, args: ReadonlyArray<string>) => command({ cwd, command: 'git', args })
  const jj = (cwd: string, args: ReadonlyArray<string>) => command({ cwd, command: 'jj', args })
  yield* fs.makeDirectory(seed, { recursive: true })
  yield* git(root, ['init', '-q', '--bare', '-b', 'main', origin])
  yield* git(seed, ['init', '-q', '-b', 'main'])
  yield* fs.writeFileString(path.join(seed, 'a'), 'a\n')
  yield* git(seed, ['add', 'a'])
  yield* git(seed, ['commit', '-qm', 'base'])
  yield* git(seed, ['remote', 'add', 'origin', origin])
  yield* git(seed, ['push', '-q', 'origin', 'main'])
  const run = (args: ReadonlyArray<string>, options: { readonly env?: Readonly<Record<string, string>>; readonly cwd?: string } = {}) =>
    command({ cwd: options.cwd ?? seed, command: process.execPath, args: [script, ...args], env: options.env })
  const heads = () =>
    Effect.gen(function* () {
      const listed = yield* git(origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
      assert.strictEqual(listed.exitCode, 0, listed.stderr)

      return listed.stdout.trim().split('\n').filter(Boolean).toSorted()
    })
  const push = (branches: ReadonlyArray<string>) =>
    Effect.forEach(branches, branch => git(seed, ['push', '-q', 'origin', `main:refs/heads/${branch}`]), { discard: true })
  /** Pushes `branch` holding one commit main does not have, titled `title` and writing `text` to `file`. */
  const pushWork = (input: { readonly branch: string; readonly title: string; readonly file: string; readonly text: string }) =>
    Effect.gen(function* () {
      yield* git(seed, ['switch', '-q', '-c', input.branch, 'main'])
      yield* fs.writeFileString(path.join(seed, input.file), input.text)
      yield* git(seed, ['add', '-A'])
      yield* git(seed, ['commit', '-qm', input.title])
      yield* git(seed, ['push', '-q', 'origin', input.branch])
      yield* git(seed, ['switch', '-q', 'main'])

      return (yield* git(seed, ['rev-parse', input.branch])).stdout.trim()
    })

  /**
   * Records every rewrite of the refs in `checkout` from now on; the effect it answers reads those that touched a ref
   * ending in `suffix`. git runs this hook once per rewrite, with one line per ref; jj's own export runs none, so a ref
   * missing here is one jj was left to delete by itself.
   */
  const rewrites = (checkout: string, suffix: string) =>
    Effect.gen(function* () {
      const log = path.join(root, `${path.basename(checkout)}.log`)
      const hook = path.join(checkout, '.git', 'hooks', 'reference-transaction')
      yield* fs.makeDirectory(path.dirname(hook), { recursive: true })
      yield* fs.writeFileString(hook, `#!/bin/sh\n[ "$1" = committed ] || exit 0\n{ echo rewrite; cat; } >> '${log}'\n`)
      yield* fs.chmod(hook, 0o755)

      return Effect.map(fs.readFileString(log).pipe(Effect.orElseSucceed(() => '')), text =>
        text
          .split('rewrite\n')
          // A line with no old value is git preparing the packed file, or a ref it created: not one it deleted.
          .map(block => block.split('\n').flatMap(line => (/^0+ /u.test(line) ? [] : (line.split(' ')[2] ?? []))))
          .filter(refs => refs.some(ref => ref.endsWith(suffix)))
          .map(refs => refs.toSorted()),
      )
    })

  return { fs, path, root, seed, origin, git, jj, run, heads, push, pushWork, rewrites }
})

type Git = (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<Captured, never, ChildProcessSpawner.ChildProcessSpawner>

/** Writes a commit object by hand and pushes it as `branch`. */
const hashed = Effect.fn('hand-written commit')(function* (input: { readonly git: Git; readonly cwd: string; readonly branch: string; readonly text: string }) {
  const fs = yield* FileSystem.FileSystem
  const file = `${input.cwd}/.git/hand-written`
  yield* fs.writeFileString(file, input.text)
  const written = yield* input.git(input.cwd, ['hash-object', '-t', 'commit', '-w', file])
  const sha = written.stdout.trim()
  // An empty name would turn the push below into a deletion, which git answers with success.
  assert.match(sha, /^[0-9a-f]{40}$/u, `${written.stderr}\n${input.text}`)
  const pushed = yield* input.git(input.cwd, ['push', '-q', 'origin', `${sha}:refs/heads/${input.branch}`])
  assert.strictEqual(pushed.exitCode, 0, pushed.stderr)

  return sha
})

/** `fixture`, with a jj repository of the same origin where lines are written and amended, as a thread does it. */
const replacedFixture = Effect.gen(function* () {
  const base = yield* fixture
  const { fs, path, root, seed, origin, git, jj } = base
  yield* git(seed, ['config', 'user.email', 't@t'])
  const local = path.join(root, 'local')
  yield* fs.makeDirectory(local)
  yield* jj(local, ['git', 'init', '--colocate'])
  yield* jj(local, ['git', 'remote', 'add', 'origin', origin])
  const fetched = yield* jj(local, ['git', 'fetch', '--remote', 'origin'])
  assert.strictEqual(fetched.exitCode, 0, fetched.stderr)
  yield* jj(local, ['bookmark', 'track', 'main@origin'])
  // Each version one minute after the last: the rule compares commit times in whole seconds, and on a fast run an amend
  // falls into the second of the commit it amends.
  const minutes = yield* Ref.make(0)
  /** Writes one commit on `from`, or amends the one `amend` names, and pushes it as `branch`; answers its commit. */
  const line = (input: { readonly from?: string; readonly amend?: string; readonly branch: string; readonly text: string }) =>
    Effect.gen(function* () {
      const file = (input.amend ?? input.branch).replaceAll('/', '-')
      const moved = input.amend === undefined ? yield* jj(local, ['new', input.from ?? 'main']) : yield* jj(local, ['edit', '--ignore-immutable', input.amend])
      assert.strictEqual(moved.exitCode, 0, moved.stderr)
      // jj moves the bookmark of an amended commit along: the pushed name must keep the old version.
      yield* fs.writeFileString(path.join(local, file), `${input.text}\n`)
      const minute = String(yield* Ref.updateAndGet(minutes, count => count + 1)).padStart(2, '0')
      const at = `debug.commit-timestamp="2026-01-01T00:${minute}:00Z"`
      const described = yield* jj(local, ['describe', '--ignore-immutable', '-m', `feat: ${file}`, '--config', at])
      assert.strictEqual(described.exitCode, 0, described.stderr)
      const sha = (yield* jj(local, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).stdout.trim()
      const pushed = yield* git(local, ['push', '-q', 'origin', `${sha}:refs/heads/${input.branch}`])
      assert.strictEqual(pushed.exitCode, 0, pushed.stderr)
      if (input.amend === undefined) {
        // Not `@`: a pushed commit is immutable to jj, which has moved on to an empty one above it.
        const named = yield* jj(local, ['bookmark', 'create', input.branch, '-r', sha])
        assert.strictEqual(named.exitCode, 0, named.stderr)
      }

      return sha
    })

  return { ...base, local, line }
})

/** `replacedFixture`, with names that only the jj repository has and a `main` that took some of their work. */
const localFixture = Effect.gen(function* () {
  const base = yield* replacedFixture
  const { fs, path, root, seed, git, jj, local } = base
  /** Lets jj keep the commits of a forgotten name in its lists, as the shared repository does. */
  const keepCommits = fs.writeFileString(path.join(root, 'jj-config.toml'), 'git.abandon-unreachable-commits = false\n')
  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const done = yield* jj(cwd, args)
      assert.strictEqual(done.exitCode, 0, done.stderr)

      return done.stdout.trim()
    })
  /** One commit on the first main, titled after its file, months old unless `fresh`. */
  const written = (input: {
    readonly file: string
    readonly text: string
    readonly names: ReadonlyArray<string>
    readonly author?: string
    readonly fresh?: boolean
  }) =>
    Effect.gen(function* () {
      const old = input.fresh === true ? [] : ['--config', 'debug.commit-timestamp="2026-01-01T00:00:00Z"']
      const by = input.author === undefined ? [] : ['--config', `user.email="${input.author}"`]
      yield* ok(local, ['new', 'root()+ & ::main', ...by])
      yield* fs.writeFileString(path.join(local, input.file), input.text)
      yield* ok(local, ['describe', '-m', `feat: ${input.file}`, ...old, ...by])
      const sha = yield* ok(local, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])
      for (const name of input.names) yield* ok(local, ['bookmark', 'create', name, '-r', sha])

      return sha
    })
  /** Lands files on main as commits of their own, and lets the jj repository see it. */
  const land = (files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      for (const [file, text] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(path.join(seed, file)), { recursive: true })
        yield* fs.writeFileString(path.join(seed, file), text)
        yield* git(seed, ['add', '-A'])
        yield* git(seed, ['commit', '-qm', `feat: ${file}`])
      }
      const pushed = yield* git(seed, ['push', '-q', 'origin', 'main'])
      assert.strictEqual(pushed.exitCode, 0, pushed.stderr)
      yield* ok(local, ['new', 'root()'])
      yield* ok(local, ['git', 'fetch', '--remote', 'origin'])
    })
  const names = Effect.map(ok(local, ['bookmark', 'list', '-T', 'if(!remote && present, name ++ "\\n")']), text => text.split('\n').toSorted())
  const forgotten = fs.readFileString(path.join(seed, '.git', 'delete-landed-forgotten.tsv')).pipe(Effect.orElseSucceed(() => ''))

  /** Runs it inside the clone's git folder, as the queue does in its bare clone: there `refs/remotes/origin/main` is a file too. */
  const run = (args: ReadonlyArray<string>, options: { readonly env?: Readonly<Record<string, string>> } = {}) =>
    base.run(args, { ...options, cwd: path.join(seed, '.git') })

  return { ...base, run, keepCommits, ok, written, land, names, forgotten }
})

describe('delete-landed', () => {
  it.effect('deletes the landed line and its companions and skips missing, main and unreachable remotes', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, seed, run, heads, push, pushWork } = yield* fixture
        yield* push(['l-one', 'autofix-l-one', 'agent-imp-l-one', 'relay-autofix-l-one'])
        yield* pushWork({ branch: 'l-two', title: 'feat: two', file: 'two', text: 'two\n' })
        yield* pushWork({ branch: 'autofix-l-two', title: 'fix: two', file: 'two', text: 'two, fixed\n' })
        const deleted = yield* run(['origin', 'l-one', 'l-gone', 'main'])
        assert.strictEqual(deleted.exitCode, 0, deleted.stderr)
        assert.strictEqual(deleted.stdout.trim(), 'DELETED l-one autofix-l-one agent-imp-l-one relay-autofix-l-one')
        assert.deepStrictEqual(yield* heads(), ['autofix-l-two', 'l-two', 'main'])

        const again = yield* run(['origin', 'l-one'])
        assert.strictEqual(again.exitCode, 0, again.stderr)
        assert.strictEqual(again.stdout.trim(), '')

        const missing = yield* run([path.join(path.dirname(seed), 'missing.git'), 'l-two'])
        assert.strictEqual(missing.exitCode, 0)
        assert.match(missing.stdout, /^DELETE_FAILED ls-remote /u)

        const usage = yield* run([])
        assert.strictEqual(usage.exitCode, 2)
        assert.match(usage.stderr, /usage: delete-landed\.ts <remote>/u)
        assert.isTrue(yield* fs.exists(path.join(seed, 'a')))
      }),
    ),
  )

  // Planted faults: delete without the lease; know a moved branch by one wording of git; sweep the branch just kept, whose
  // work main holds here.
  for (const { moment, plant } of [
    { moment: 'before the push reads origin', plant: 'receive-pack' },
    { moment: 'while origin deletes', plant: 'update hook' },
  ] as const)
    it.effect(`keeps a branch pushed again after the listing, ${moment}, through the sweep too, and deletes the others`, () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, seed, origin, git, run, heads, push } = yield* fixture
          yield* push(['l-one', 'autofix-l-one'])
          yield* git(seed, ['commit', '-q', '--allow-empty', '-m', 'again'])
          const again = (yield* git(seed, ['rev-parse', 'HEAD'])).stdout.trim()
          // Origin has the commit, on no branch: the plant moves l-one to it.
          yield* git(seed, ['push', '-q', 'origin', 'HEAD:refs/later/again'])
          const move = `update-ref refs/heads/l-one ${again}`
          const file = plant === 'update hook' ? path.join(origin, 'hooks', 'update') : path.join(root, 'receive-pack')
          yield* fs.makeDirectory(path.dirname(file), { recursive: true })
          yield* fs.writeFileString(
            file,
            plant === 'update hook'
              ? `#!/bin/sh\n[ "$1" != refs/heads/l-one ] || git ${move}\n`
              : `#!/bin/sh\ngit --git-dir="$1" ${move}\nexec git receive-pack "$@"\n`,
          )
          yield* fs.chmod(file, 0o755)
          if (plant === 'receive-pack') yield* git(seed, ['config', 'remote.origin.receivepack', file])
          const outcome = yield* run(['origin', 'l-one'])
          assert.strictEqual(outcome.exitCode, 0, outcome.stderr)
          assert.deepStrictEqual(outcome.stdout.trim().split('\n'), ['DELETED autofix-l-one', 'KEPT l-one: pushed or queued again since the landing'])
          assert.deepStrictEqual(yield* heads(), ['l-one', 'main'])
          assert.strictEqual((yield* git(origin, ['rev-parse', 'refs/heads/l-one'])).stdout.trim(), again)
        }),
      ),
    )

  /** The queue's ledger file, with one event per line. */
  const ledgerOf = (t: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly root: string }, rows: ReadonlyArray<string>) => {
    const file = t.path.join(t.root, 'ledger.tsv')

    return Effect.as(t.fs.writeFileString(file, rows.map((row, index) => `${String(index + 1)}\t2026-12-26 10:00:00\t${row}\n`).join('')), file)
  }

  // Planted fault: take the tips of now for those of the landing.
  it.live('a landed branch pushed again before its clean-up began stays, and so does one origin only got since', () =>
    live(
      Effect.gen(function* () {
        const { seed, origin, git, run, heads, push } = yield* fixture
        yield* push(['l-one', 'autofix-l-one', 'l-two'])
        const tips = (yield* git(seed, ['ls-remote', '--heads', 'origin'])).stdout
        yield* git(seed, ['commit', '-q', '--allow-empty', '-m', 'again'])
        const again = (yield* git(seed, ['rev-parse', 'HEAD'])).stdout.trim()
        yield* git(seed, ['push', '-q', 'origin', 'HEAD:refs/heads/l-one', 'HEAD:refs/heads/agent-imp-l-one'])
        const outcome = yield* run(['origin', 'l-one', 'l-two'], { env: { DELETE_LANDED_TIPS: tips } })
        assert.deepStrictEqual(outcome.stdout.trim().split('\n'), [
          'DELETED autofix-l-one l-two',
          'KEPT l-one agent-imp-l-one: pushed or queued again since the landing',
        ])
        assert.deepStrictEqual(yield* heads(), ['agent-imp-l-one', 'l-one', 'main'])
        assert.strictEqual((yield* git(origin, ['rev-parse', 'refs/heads/l-one'])).stdout.trim(), again)
        assert.strictEqual((yield* git(seed, ['rev-parse', 'refs/remotes/origin/l-one'])).stdout.trim(), again, 'and its tracking ref')
      }),
    ),
  )

  // Planted faults: trust the open lines handed over at the start, for the landed names or for the sweep.
  it.live('a line queued since the landing keeps its branch, landed name or piece, and its local name', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const { fs, path, root, jj, run, heads, push } = t
        yield* push(['l-one', 'autofix-l-one', 'l-piece', 'l-done', 'l-old'])
        const local = path.join(root, 'local')
        yield* fs.makeDirectory(local)
        yield* jj(local, ['git', 'init'])
        for (const bookmark of ['l-one', 'l-done']) yield* jj(local, ['bookmark', 'create', bookmark, '-r', '@'])
        const ledger = yield* ledgerOf(t, ['l-one\tqueued\tby=t', 'l-piece\trunning\tby=t', 'l-old\tpushed\tby=t'])
        const outcome = yield* run(['origin', 'l-one', 'l-done'], {
          env: { DELETE_LANDED_LEDGER: ledger, DELETE_LANDED_JJ_REPO: local, DELETE_LANDED_LOCAL: 'off' },
        })
        assert.strictEqual(outcome.exitCode, 0, outcome.stderr)
        assert.include(outcome.stdout, 'DELETED l-done\nKEPT l-one autofix-l-one: pushed or queued again since the landing\nFORGOT l-done\n')
        assert.include(outcome.stdout, 'SWEEP_KEPT l-piece: queued since the listing')
        assert.match(outcome.stdout, /SWEPT l-old@/u)
        assert.deepStrictEqual(yield* heads(), ['autofix-l-one', 'l-one', 'l-piece', 'main'])
        assert.strictEqual((yield* jj(local, ['bookmark', 'list', '-T', 'name ++ "\\n"'])).stdout.trim(), 'l-one')
      }),
    ),
  )

  for (const { unknown, env } of [
    { unknown: 'the queue file', env: { DELETE_LANDED_LEDGER: '/nowhere/ledger.tsv' } },
    { unknown: "the landing's own branches", env: { DELETE_LANDED_TIPS: '?', DELETE_LANDED_SWEEP_SECONDS: '0' } },
  ] as const)
    it.live(`deletes no landed branch while ${unknown} cannot be read, and says so`, () =>
      live(
        Effect.gen(function* () {
          const { run, heads, push } = yield* fixture
          yield* push(['l-one', 'l-piece'])
          assert.match((yield* run(['origin', 'l-one'], { env })).stdout, /^DELETE_FAILED /u)
          assert.deepStrictEqual(yield* heads(), ['l-one', 'l-piece', 'main'])
        }),
      ),
    )

  it.live('forgets the same local jj bookmarks once the remote side is clean, leaving other lines alone', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, seed, git, jj, run, heads, push, pushWork } = yield* fixture
        yield* push(['l-a', 'autofix-l-a'])
        yield* pushWork({ branch: 'l-other', title: 'feat: other', file: 'other', text: 'other\n' })
        const local = path.join(root, 'local')
        yield* fs.makeDirectory(local)
        const init = yield* jj(local, ['git', 'init'])
        assert.strictEqual(init.exitCode, 0, init.stderr)
        for (const bookmark of ['l-a', 'autofix-l-a', 'l-other']) {
          const created = yield* jj(local, ['bookmark', 'create', bookmark, '-r', '@'])
          assert.strictEqual(created.exitCode, 0, created.stderr)
        }
        const outcome = yield* run(['origin', 'l-a'], { env: { DELETE_LANDED_JJ_REPO: local, DELETE_LANDED_LOCAL: 'off' } })
        assert.strictEqual(outcome.exitCode, 0, outcome.stderr)
        assert.deepStrictEqual(outcome.stdout.trim().split('\n'), ['DELETED l-a autofix-l-a', 'FORGOT l-a autofix-l-a'])
        assert.deepStrictEqual(yield* heads(), ['l-other', 'main'])
        const bookmarks = yield* jj(local, ['bookmark', 'list', '-T', 'name ++ "\\n"'])
        assert.strictEqual(bookmarks.exitCode, 0, bookmarks.stderr)
        assert.deepStrictEqual(bookmarks.stdout.trim().split('\n'), ['l-other'])
        const remote = yield* git(seed, ['ls-remote', '--heads', 'origin'])
        assert.strictEqual(remote.exitCode, 0, remote.stderr)
        assert.notInclude(remote.stdout, 'refs/heads/l-a')
      }),
    ),
  )

  it.live('sweeps the pieces a landed line merged, and keeps open lines, pull request heads, keep/ and unlanded work', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, seed, origin, git, run, heads, push, pushWork } = yield* fixture
        const same = yield* pushWork({ branch: 'l-piece', title: 'feat: piece', file: 'piece', text: 'piece\n' })
        const revised = yield* pushWork({ branch: 'l-piece-old', title: 'feat: revised', file: 'revised', text: 'first try\n' })
        yield* pushWork({ branch: 'l-open', title: 'feat: open', file: 'open', text: 'open\n' })
        yield* pushWork({ branch: 'l-pull', title: 'feat: pull', file: 'pull', text: 'pull\n' })
        yield* pushWork({ branch: 'l-real', title: 'feat: real work', file: 'real', text: 'real\n' })
        yield* git(origin, ['update-ref', 'refs/pull/7/head', 'refs/heads/l-pull'])
        // The merged line lands: three pieces as they were, one revised under its title.
        yield* fs.writeFileString(path.join(seed, 'before'), 'main moved\n')
        yield* git(seed, ['add', '-A'])
        yield* git(seed, ['commit', '-qm', 'chore: main moved'])
        yield* git(seed, ['cherry-pick', 'l-piece', 'l-open', 'l-pull'])
        yield* fs.writeFileString(path.join(seed, 'revised'), 'second try\n')
        yield* git(seed, ['add', '-A'])
        yield* git(seed, ['commit', '-qm', 'feat: revised'])
        yield* git(seed, ['push', '-q', 'origin', 'main'])
        yield* push(['l-merged', 'keep/mine'])

        const swept = yield* run(['origin', 'l-merged'], { env: { DELETE_LANDED_KEEP: 'l-open l-elsewhere' } })
        assert.strictEqual(swept.exitCode, 0, swept.stderr)
        assert.deepStrictEqual(yield* heads(), ['keep/mine', 'l-open', 'l-pull', 'l-real', 'main'])
        assert.match(swept.stdout, /^DELETED l-merged\nSWEPT /u)
        assert.include(swept.stdout, `l-piece@${same.slice(0, 12)}`)
        assert.strictEqual((yield* git(seed, ['rev-parse', 'refs/landed/l-piece-old'])).stdout.trim(), revised, 'a swept tip stays in the clone')

        const over = yield* run(['origin', 'l-merged'], { env: { DELETE_LANDED_KEEP: 'l-open', DELETE_LANDED_BRANCH_BUDGET: '4' } })
        assert.strictEqual(over.stdout.trim(), 'OVER_BUDGET origin holds 5 branches, over 4: keep/mine l-open l-pull l-real main')
      }),
    ),
  )

  it.live('every ref of a landed line goes in one rewrite, in the checkout and in the jj repository', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, seed, git, jj, run, push, pushWork, rewrites } = yield* fixture
        yield* push(['l-a', 'autofix-l-a'])
        yield* pushWork({ branch: 'l-other', title: 'feat: other', file: 'other', text: 'other\n' })
        const local = path.join(root, 'local')
        yield* fs.makeDirectory(local)
        yield* jj(local, ['git', 'init', '--colocate'])
        yield* jj(local, ['git', 'remote', 'add', 'origin', path.join(root, 'origin.git')])
        const fetched = yield* jj(local, ['git', 'fetch', '--remote', 'origin'])
        assert.strictEqual(fetched.exitCode, 0, fetched.stderr)
        for (const bookmark of ['l-a', 'autofix-l-a', 'l-other']) yield* jj(local, ['bookmark', 'create', bookmark, '-r', '@'])

        const inSeed = yield* rewrites(seed, 'l-a')
        const inLocal = yield* rewrites(local, 'l-a')

        const outcome = yield* run(['origin', 'l-a'], { env: { DELETE_LANDED_JJ_REPO: local } })
        assert.deepStrictEqual(outcome.stdout.trim().split('\n'), ['DELETED l-a autofix-l-a', 'FORGOT l-a autofix-l-a'])
        const tracking = ['refs/remotes/origin/autofix-l-a', 'refs/remotes/origin/l-a']
        assert.deepStrictEqual(yield* inSeed, [tracking])
        assert.deepStrictEqual(yield* inLocal, [['refs/heads/autofix-l-a', 'refs/heads/l-a', ...tracking]])
        const left = yield* git(local, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
        assert.deepStrictEqual(left.stdout.trim().split('\n'), ['refs/heads/l-other', 'refs/remotes/origin/l-other', 'refs/remotes/origin/main'])
        const known = yield* jj(local, ['bookmark', 'list', '--all-remotes', '-T', 'name ++ "\\n"'])
        assert.notInclude(known.stdout, 'l-a\n', 'and jj agrees')
      }),
    ),
  )

  it.live('the refs of every swept branch go in one rewrite', () =>
    live(
      Effect.gen(function* () {
        const { git, run, push, seed, heads, rewrites } = yield* fixture
        yield* push(['l-piece-one', 'l-piece-two'])
        const inSeed = yield* rewrites(seed, 'l-piece-one')
        assert.match((yield* run(['origin', 'l-gone'])).stdout, /^SWEPT /u)
        assert.deepStrictEqual(yield* heads(), ['main'])
        assert.deepStrictEqual(yield* inSeed, [['refs/remotes/origin/l-piece-one', 'refs/remotes/origin/l-piece-two']])
        const left = yield* git(seed, ['for-each-ref', '--format=%(refname)', 'refs/remotes'])
        assert.strictEqual(left.stdout.trim(), 'refs/remotes/origin/main')
      }),
    ),
  )

  it.live('a refused push leaves the branches and the refs that track them', () =>
    live(
      Effect.gen(function* () {
        const { fs, path, root, seed, git, run, heads, push } = yield* fixture
        yield* push(['l-a', 'autofix-l-a'])
        const tracked = git(seed, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes'])
        const before = (yield* tracked).stdout
        assert.include(before, 'refs/remotes/origin/l-a ')
        const hook = path.join(root, 'origin.git', 'hooks', 'pre-receive')
        yield* fs.makeDirectory(path.dirname(hook), { recursive: true })
        yield* fs.writeFileString(hook, '#!/bin/sh\nexit 1\n')
        yield* fs.chmod(hook, 0o755)
        // The sweep then tries the same two, whose work main holds, and is refused as well.
        assert.match((yield* run(['origin', 'l-a'])).stdout, /^DELETE_FAILED l-a autofix-l-a: .*\nSWEEP_KEPT /u)
        assert.deepStrictEqual(yield* heads(), ['autofix-l-a', 'l-a', 'main'])
        assert.strictEqual((yield* tracked).stdout, before)
      }),
    ),
  )

  it.live(
    'a replaced version is named first, goes when that is switched on and proven, and has its way back',
    () =>
      live(
        Effect.gen(function* () {
          const { path, root, seed, origin, git, run, heads, line, local, jj } = yield* replacedFixture
          const old = yield* line({ from: 'main', branch: 'l-x', text: 'one' })
          for (const name of ['l-queued', 'l-named', 'l-red', 'l-pull', 'keep/x']) yield* line({ from: 'main', branch: name, text: name })
          const pushed = yield* heads()
          // Every one of them is amended and pushed under a new name, so each looks replaced and each has its proof.
          for (const name of ['l-x', 'l-queued', 'l-named', 'l-red', 'l-pull', 'keep/x'])
            yield* line({ amend: name, branch: `${name.replace('/', '-')}-2`, text: `${name}, reworked` })
          const above = yield* git(local, ['rev-list', '--count', 'main..origin/l-x-2'])
          assert.strictEqual(above.stdout.trim(), '1', 'l-x-2 holds the reworked commit in place of the old one, not above it')
          yield* git(origin, ['update-ref', 'refs/pull/7/head', 'refs/heads/l-pull'])
          yield* jj(local, ['new', 'main@origin'])
          const all = yield* heads()
          assert.lengthOf(all, pushed.length * 2 - 1)
          const env = {
            DELETE_LANDED_KEEP: 'l-queued',
            DELETE_LANDED_UNTOUCHED: 'l-named',
            DELETE_LANDED_REFUSED: 'l-red',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_SETTLED_SECONDS: '0',
          }
          const why = `l-x@${old.slice(0, 12)}: replaced by l-x-2`
          const said = (output: string) => output.split('\n').filter(row => /SWEEP|SWEPT|LISTED/u.test(row) && !row.includes('l-red'))

          assert.deepStrictEqual(said((yield* run(['--preview', 'origin'], { env: { ...env, DELETE_LANDED_REPLACED: 'delete' } })).stdout), [
            `WOULD_SWEEP ${why}`,
          ])
          const named = yield* run(['origin', 'l-gone'], { env })
          assert.deepStrictEqual(said(named.stdout), [`WOULD_SWEEP ${why}`], 'a preview until it is switched on')
          assert.match(named.stdout, /LISTED l-red@.*; stays: a refused line waits for its fix/u)
          assert.deepStrictEqual(yield* heads(), all)

          yield* git(seed, ['update-ref', 'refs/heads/keep/l-x', 'main'])
          const swept = yield* run(['origin', 'l-gone'], { env: { ...env, DELETE_LANDED_REPLACED: 'delete' } })
          const row = said(swept.stdout)
          assert.lengthOf(row, 1, swept.stdout)
          assert.isTrue(row[0]?.startsWith(`SWEPT ${why}; back: git --git-dir=`), row[0])
          assert.deepStrictEqual(
            yield* heads(),
            all.filter(name => name !== 'l-x'),
          )
          const kept = yield* git(seed, ['rev-parse', `refs/heads/keep/l-x-${old.slice(0, 12)}`])
          assert.strictEqual(kept.stdout.trim(), old, 'kept beside the other version of that name')
          yield* git(path.join(root), (row[0]?.split('; back: git ')[1] ?? '').split(' '))
          assert.deepStrictEqual(yield* heads(), all, 'the line in the log brings it back')
        }),
      ),
    // About 90 starts of jj, git and node: up to 10 s on a busy host.
    40_000,
  )

  it.live(
    'an unproven version is listed and stays, and so does the work of another author',
    () =>
      live(
        Effect.gen(function* () {
          const { git, run, heads, line, local, jj } = yield* replacedFixture
          // The same change id written by hand, as after a rebase in another clone: the evolution log knows nothing of it.
          yield* line({ from: 'main', branch: 'l-x', text: 'one' })
          const plain = (yield* git(local, ['cat-file', 'commit', 'l-x'])).stdout
          const later = plain.replace(/^(committer .*> )(\d+)/mu, (_, who: string, at: string) => `${who}${String(Number(at) + 500)}`)
          assert.match(plain, /^change-id /mu, 'jj writes the change id into the commit')
          assert.include(plain, `parent ${(yield* git(local, ['rev-parse', 'main'])).stdout.trim()}`, 'the copy stands beside l-x, not on it')
          yield* hashed({ git, cwd: local, branch: 'l-x-copy', text: later })
          // The very same commit under more work: only its author keeps it.
          yield* line({ from: 'main', branch: 'l-own', text: 'own' })
          const theirs = (yield* git(local, ['cat-file', 'commit', 'l-own'])).stdout.replace('t@t', 'someone@else')
          const sha = yield* hashed({ git, cwd: local, branch: 'l-theirs', text: theirs })
          yield* hashed({
            git,
            cwd: local,
            branch: 'l-theirs-2',
            text: later.replace(/^parent .*$/mu, `parent ${sha}`).replace(/^change-id (.)/mu, (_, first: string) => `change-id ${first === 'k' ? 'l' : 'k'}`),
          })
          yield* jj(local, ['new', 'main@origin'])
          const all = yield* heads()
          assert.lengthOf(all, 6)
          const env = {
            DELETE_LANDED_REPLACED: 'delete',
            DELETE_LANDED_REFUSED: '-',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_SETTLED_SECONDS: '0',
          }
          const { stdout } = yield* run(['origin', 'l-gone'], { env })
          assert.match(stdout, /LISTED l-x@.*: looks replaced by l-x-copy; stays: not every commit is proven/u, stdout)
          assert.match(stdout, /LISTED l-theirs@.*; stays: it holds work of another author/u, stdout)
          assert.notInclude(stdout, 'SWEPT')
          assert.deepStrictEqual(yield* heads(), all)
        }),
      ),
    // About 60 starts of jj, git and node: 4 to 10 s on a busy host.
    40_000,
  )

  it.live(
    'a branch goes only after its rest, with the refused lines and the workspaces known, and never from under a workspace',
    () =>
      live(
        Effect.gen(function* () {
          const { run, heads, line, local, jj } = yield* replacedFixture
          yield* line({ from: 'main', branch: 'l-one', text: 'first' })
          yield* line({ from: 'l-one', branch: 'l-two', text: 'second' })
          yield* line({ from: 'l-two', branch: 'l-three', text: 'third' })
          yield* jj(local, ['new', 'l-two'])
          const all = yield* heads()
          const known = { DELETE_LANDED_REPLACED: 'delete', DELETE_LANDED_JJ_REPO: local, DELETE_LANDED_REFUSED: '-', DELETE_LANDED_SETTLED_SECONDS: '0' }
          const told = (env: Readonly<Record<string, string>>) => Effect.map(run(['origin', 'l-gone'], { env: { ...known, ...env } }), ({ stdout }) => stdout)

          assert.match(yield* told({ DELETE_LANDED_SETTLED_SECONDS: '3600' }), /LISTED l-one@.*; stays: its tip moved, or was first seen, too recently/u)
          assert.match(yield* told({ DELETE_LANDED_JJ_REPO: '' }), /LISTED l-one@.*; stays: the workspaces could not be read/u)
          for (const refused of ['', '?'])
            assert.match(yield* told({ DELETE_LANDED_REFUSED: refused }), /LISTED l-one@.*; stays: the refused lines are not known/u)
          assert.deepStrictEqual(yield* heads(), all)

          const last = yield* told({})
          assert.match(last, /LISTED l-two@.*; stays: a workspace stands on it/u, last)
          assert.match(last, /SWEPT l-one@.*: replaced by l-t/u, last)
          assert.deepStrictEqual(
            yield* heads(),
            all.filter(name => name !== 'l-one'),
          )
        }),
      ),
    40_000,
  )

  it.live(
    'a withdrawn line goes after its grace, also when nothing was pushed, and not when it was committed to since',
    () =>
      live(
        Effect.gen(function* () {
          const { seed, git, run, heads, line, local, jj } = yield* replacedFixture
          const old = yield* line({ from: 'main', branch: 'l-gone', text: 'gone' })
          yield* line({ from: 'main', branch: 'l-queued', text: 'queued' })
          yield* line({ from: 'main', branch: 'l-other', text: 'other' })
          yield* jj(local, ['new', 'main@origin'])
          const all = yield* heads()
          const written = Number((yield* git(local, ['log', '-1', '--format=%ct', old])).stdout.trim())
          const told = (at: number, env: Readonly<Record<string, string>> = {}) =>
            Effect.map(
              run(['origin'], {
                env: {
                  DELETE_LANDED_REPLACED: 'delete',
                  DELETE_LANDED_JJ_REPO: local,
                  DELETE_LANDED_REFUSED: '-',
                  DELETE_LANDED_SETTLED_SECONDS: '0',
                  DELETE_LANDED_WITHDRAWN_SECONDS: '0',
                  DELETE_LANDED_KEEP: 'l-queued',
                  DELETE_LANDED_WITHDRAWN: `l-gone:${String(at)} l-queued:${String(at)}`,
                  ...env,
                },
              }),
              ({ stdout }) => stdout,
            )
          const stays = (why: string) => `LISTED l-gone@${old.slice(0, 12)}: withdrawn from the queue; stays: ${why}\n`

          // The fixture's commits are months old: only a line withdrawn just now is inside its grace.
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
          assert.strictEqual(yield* told(now, { DELETE_LANDED_WITHDRAWN_SECONDS: '900' }), stays('it may be queued again'))
          assert.strictEqual(yield* told(written - 1), stays('it was committed to after that'))
          assert.strictEqual(yield* told(written, { DELETE_LANDED_REFUSED: 'l-gone' }), stays('a refused line waits for its fix'))
          assert.strictEqual(yield* told(written, { DELETE_LANDED_SETTLED_SECONDS: '3600' }), stays('its tip moved, or was first seen, too recently'))
          assert.include(yield* told(written, { DELETE_LANDED_REPLACED: 'preview' }), 'WOULD_SWEEP l-gone@')
          assert.deepStrictEqual(yield* heads(), all)

          assert.match(yield* told(written), /^SWEPT l-gone@[0-9a-f]{12}: withdrawn from the queue; back: git .*\n$/u)
          assert.deepStrictEqual(
            yield* heads(),
            all.filter(name => name !== 'l-gone'),
          )
          assert.strictEqual((yield* git(seed, ['rev-parse', 'refs/heads/keep/l-gone'])).stdout.trim(), old)
        }),
      ),
    // About 60 starts of jj, git and node: 4 to 10 s on a busy host.
    40_000,
  )

  it.live(
    'a withdrawn line stays while it is the last branch with the work of one deleted earlier',
    () =>
      live(
        Effect.gen(function* () {
          const { seed, git, run, heads, line, local, jj } = yield* replacedFixture
          yield* line({ from: 'main', branch: 'l-keys', text: 'keys' })
          const lane = yield* line({ from: 'l-keys', branch: 'l-lane', text: 'lane' })
          yield* jj(local, ['new', 'main@origin'])
          const env = {
            DELETE_LANDED_REPLACED: 'delete',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_REFUSED: '-',
            DELETE_LANDED_SETTLED_SECONDS: '0',
            DELETE_LANDED_WITHDRAWN_SECONDS: '0',
          }
          assert.match((yield* run(['origin'], { env })).stdout, /^SWEPT l-keys@.*: replaced by l-lane; back: /u)
          const written = (yield* git(seed, ['log', '-1', '--format=%ct', lane])).stdout.trim()
          const withdrawn = { env: { ...env, DELETE_LANDED_WITHDRAWN: `l-lane:${written}` } }
          assert.strictEqual(
            (yield* run(['origin'], withdrawn)).stdout,
            `LISTED l-lane@${lane.slice(0, 12)}: withdrawn from the queue; stays: no other branch holds the work of l-keys, deleted earlier\n`,
          )
          assert.deepStrictEqual(yield* heads(), ['l-lane', 'main'])

          yield* line({ from: 'l-keys', branch: 'l-next', text: 'next' })
          yield* jj(local, ['new', 'main@origin'])
          assert.match((yield* run(['origin'], withdrawn)).stdout, /SWEPT l-lane@.*: withdrawn from the queue; back: /u)
          assert.deepStrictEqual(yield* heads(), ['l-next', 'main'])
        }),
      ),
    // About 60 starts of jj, git and node: 4 to 10 s on a busy host.
    40_000,
  )

  it.live(
    'a refused line goes once the version that replaced it is in the queue',
    () =>
      live(
        Effect.gen(function* () {
          const { fs, path, root, run, heads, line, local, jj } = yield* replacedFixture
          // Both versions in one second, as on a fast host: the commit times then tell nothing.
          yield* fs.writeFileString(path.join(root, 'jj-config.toml'), '[debug]\ncommit-timestamp = "2026-12-24T12:00:00+00:00"\n')
          yield* line({ from: 'main', branch: 'l-red', text: 'red' })
          yield* line({ amend: 'l-red', branch: 'l-red-2', text: 'fixed' })
          yield* jj(local, ['new', 'main@origin'])
          const env = {
            DELETE_LANDED_REPLACED: 'delete',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_REFUSED: 'l-red',
            DELETE_LANDED_SETTLED_SECONDS: '0',
          }
          assert.match((yield* run(['origin'], { env })).stdout, /LISTED l-red@.*; stays: a refused line waits for its fix/u)
          assert.deepStrictEqual(yield* heads(), ['l-red', 'l-red-2', 'main'])
          assert.match((yield* run(['origin'], { env: { ...env, DELETE_LANDED_KEEP: 'l-red-2' } })).stdout, /SWEPT l-red@.*: replaced by l-red-2; back: /u)
          assert.deepStrictEqual(yield* heads(), ['l-red-2', 'main'])
        }),
      ),
    // About 40 starts of jj, git and node: 4 to 10 s on a busy host.
    40_000,
  )

  it.live(
    'no more go in one run than the limit',
    () =>
      live(
        Effect.gen(function* () {
          const { run, heads, line, local, jj } = yield* replacedFixture
          for (const [from, branch] of [
            ['main', 'l-1'],
            ['l-1', 'l-2'],
            ['l-2', 'l-3'],
            ['l-3', 'l-4'],
          ] as const)
            yield* line({ from, branch, text: branch })
          yield* jj(local, ['new', 'main@origin'])
          const env = {
            DELETE_LANDED_REPLACED: 'delete',
            DELETE_LANDED_REFUSED: '-',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_SETTLED_SECONDS: '0',
            DELETE_LANDED_REPLACED_LIMIT: '2',
          }
          assert.match((yield* run(['origin', 'l-gone'], { env })).stdout, /REPLACED_LEFT 1: at most 2 go in one run/u)
          assert.lengthOf(yield* heads(), 3)
          yield* run(['origin', 'l-gone'], { env })
          assert.deepStrictEqual(yield* heads(), ['l-4', 'main'])
        }),
      ),
    // About 50 starts of jj, git and node: 4 to 10 s on a busy host.
    40_000,
  )

  it.live('a queue that lands on another branch than main judges against that branch and keeps it', () =>
    live(
      Effect.gen(function* () {
        const { seed, git, run, heads, push, pushWork } = yield* fixture
        yield* push(['next'])
        yield* pushWork({ branch: 'l-piece', title: 'feat: piece', file: 'piece', text: 'piece\n' })
        yield* git(seed, ['push', '-q', 'origin', 'l-piece:refs/heads/next'])
        yield* push(['l-merged'])

        const swept = yield* run(['origin', 'l-merged', 'next'], { env: { DELETE_LANDED_BASE: 'next' } })
        assert.strictEqual(swept.exitCode, 0, swept.stderr)
        assert.deepStrictEqual(yield* heads(), ['main', 'next'])
      }),
    ),
  )

  // Planted fault: judge the replaced versions against main, whatever branch the queue lands on.
  it.live(
    'a queue that lands on another branch looks for replaced versions above that branch',
    () =>
      live(
        Effect.gen(function* () {
          const { git, run, heads, line, local, jj } = yield* replacedFixture
          yield* line({ from: 'main', branch: 'keep/n', text: 'n' })
          // Another author's commit is on the base only: against main it would count as part of l-x and keep it.
          const theirs = (yield* git(local, ['cat-file', 'commit', 'keep/n'])).stdout.replace('t@t', 'someone@else')
          yield* hashed({ git, cwd: local, branch: 'next', text: theirs })
          yield* line({ from: 'next@origin', branch: 'l-x', text: 'one' })
          yield* line({ amend: 'l-x', branch: 'l-x-2', text: 'one, reworked' })
          yield* jj(local, ['new', 'main@origin'])
          const env = {
            DELETE_LANDED_REPLACED: 'delete',
            DELETE_LANDED_REFUSED: '-',
            DELETE_LANDED_JJ_REPO: local,
            DELETE_LANDED_SETTLED_SECONDS: '0',
          }
          const againstMain = yield* run(['origin', 'l-gone'], { env })
          assert.notInclude(againstMain.stdout, 'SWEPT')
          assert.deepStrictEqual(yield* heads(), ['keep/n', 'l-x', 'l-x-2', 'main', 'next'])
          const { stdout } = yield* run(['origin', 'l-gone'], { env: { ...env, DELETE_LANDED_BASE: 'next' } })
          assert.match(stdout, /SWEPT l-x@.*: replaced by l-x-2/u, stdout)
          assert.deepStrictEqual(yield* heads(), ['keep/n', 'l-x-2', 'main', 'next'])
        }),
      ),
    // About 30 starts of jj, git and node: a few seconds on a busy host.
    40_000,
  )

  it.live(
    'local names of landed work are counted by default, and with `delete` they go while whatever is used or unsure stays',
    () =>
      live(
        Effect.gen(function* () {
          const t = yield* localFixture
          const { path, root, git, jj, run, local, keepCommits, ok, written, land, names, forgotten } = t
          const done = yield* written({ file: 'done', text: 'done\n', names: ['l-done', 'keep/done', 'l-1278-done', 'l-planned', 'l-pushed', 'l-split'] })
          yield* written({ file: 'title-only', text: 'one\n', names: ['l-title-only'] })
          yield* written({ file: 'open', text: 'open\n', names: ['l-open'] })
          yield* written({ file: 'theirs', text: 'theirs\n', names: ['l-theirs'], author: 'someone@else' })
          const worked = yield* written({ file: 'worked', text: 'worked\n', names: ['l-worked'] })
          yield* ok(local, ['workspace', 'add', path.join(root, 'other'), '-r', worked])
          yield* git(local, ['push', '-q', 'origin', `${done}:refs/heads/l-pushed`])
          // Two versions of one name, as two agents make them at the same moment.
          const operation = yield* ok(local, ['op', 'log', '--no-graph', '--limit', '1', '-T', 'id'])
          yield* ok(local, ['bookmark', 'set', 'l-split', '-B', '-r', 'l-open'])
          yield* ok(local, ['bookmark', 'set', 'l-split', '-B', '-r', 'l-worked', '--at-op', operation])
          yield* land({
            other: 'other\n',
            done: 'done\n',
            'title-only': 'two\n',
            theirs: 'theirs\n',
            worked: 'worked\n',
            'plans/a.md': '- [ ] land `l-planned`\n- [x] landed `l-done`\n',
          })
          const all = yield* names
          const env = { DELETE_LANDED_JJ_REPO: local, DELETE_LANDED_SWEEP_SECONDS: '0', DELETE_LANDED_LOCAL_SETTLED_SECONDS: '0' }
          const remove = { ...env, DELETE_LANDED_LOCAL: 'delete' }

          // Without the setting jj would hide the commits: nothing is touched, and the line names the command.
          assert.match((yield* run(['origin', 'l-gone'], { env: remove })).stdout, /LOCAL_STAY .*config set --repo git\.abandon-unreachable-commits false/u)
          yield* keepCommits
          const counted = yield* run(['origin', 'l-gone'], { env })
          assert.match(counted.stdout, /WOULD_FORGET 1 local names; the list: delete-landed\.ts --preview origin/u, counted.stderr)
          for (const why of [
            'a workspace on it',
            "a thread's id in the name",
            'an open plan row names it',
            "another author's work",
            'the same title on main, other content',
          ])
            assert.include(counted.stdout, `1: ${why}`)
          const listed = yield* run(['--preview', 'origin'], { env: remove })
          assert.include(listed.stdout, `WOULD_FORGET l-done@${done}: its work is on main`)
          assert.notInclude((yield* run(['origin', 'l-gone'], { env: { ...env, DELETE_LANDED_LOCAL: 'off' } })).stdout, 'LOCAL')
          assert.deepStrictEqual(yield* names, all)
          assert.strictEqual(yield* forgotten, '')

          const tooMany = yield* run(['origin', 'l-gone'], { env: { ...remove, DELETE_LANDED_LOCAL_LIMIT: '0' } })
          assert.match(tooMany.stdout, /LOCAL_STAY no local name was removed: 1 could go, over 0 at once/u, tooMany.stderr)
          assert.deepStrictEqual(yield* names, all)
          assert.strictEqual(yield* forgotten, '')

          const queued = yield* run(['origin', 'l-gone'], { env: { ...remove, DELETE_LANDED_LEDGER: yield* ledgerOf(t, ['l-done\tqueued\tby=t']) } })
          assert.notInclude(queued.stdout, 'FORGOT', 'a line queued since keeps its name')
          assert.deepStrictEqual(yield* names, all)

          const removed = yield* run(['origin', 'l-gone'], { env: remove })
          assert.match(removed.stdout, /FORGOT 1 local names: l-done@\w+; back: jj -R .* bookmark create <name> -r <commit>/u, removed.stderr)
          assert.deepStrictEqual(
            yield* names,
            all.filter(name => name !== 'l-done'),
          )
          assert.notStrictEqual((yield* git(local, ['rev-parse', '--verify', '-q', 'refs/heads/l-done'])).exitCode, 0)
          const [, name = '', commit = ''] = (yield* forgotten).trim().split('\t')
          assert.deepStrictEqual([name, commit], ['l-done', done])
          // The commit is still in jj's lists, and the logged line brings the name back.
          assert.strictEqual(yield* ok(local, ['log', '--no-graph', '-r', `${done} & ::visible_heads()`, '-T', 'commit_id']), done)
          yield* ok(local, ['bookmark', 'create', name, '-r', commit])
          assert.deepStrictEqual(yield* names, all)
          assert.strictEqual((yield* jj(local, ['status'])).exitCode, 0)
        }),
      ),
    // About 70 starts of jj, git and node: 5 to 15 s on a busy host.
    60_000,
  )

  it.live(
    'a local name written or moved within the last day stays',
    () =>
      live(
        Effect.gen(function* () {
          const { run, local, keepCommits, ok, written, land, names } = yield* localFixture
          yield* keepCommits
          yield* written({ file: 'fresh', text: 'fresh\n', names: ['l-fresh'], fresh: true })
          yield* written({ file: 'first', text: 'first\n', names: ['l-moved'] })
          const second = yield* written({ file: 'second', text: 'second\n', names: ['l-old'] })
          yield* land({ fresh: 'fresh\n', first: 'first\n', second: 'second\n' })
          const env = { DELETE_LANDED_JJ_REPO: local, DELETE_LANDED_SWEEP_SECONDS: '0' }
          const counted = yield* run(['origin', 'l-gone'], { env })
          assert.match(counted.stdout, /WOULD_FORGET 2 local names/u, counted.stderr)
          // Its new commit is months old: only the hook's own record knows that it moved now.
          yield* ok(local, ['bookmark', 'set', 'l-moved', '-B', '-r', second])
          const removed = yield* run(['origin', 'l-gone'], { env: { ...env, DELETE_LANDED_LOCAL: 'delete' } })
          assert.include(removed.stdout, 'LOCAL_KEPT 2: written or moved too recently')
          assert.deepStrictEqual(yield* names, ['l-fresh', 'l-moved', 'main'])
        }),
      ),
    // About 35 starts of jj, git and node: a few seconds on a busy host.
    40_000,
  )
})
