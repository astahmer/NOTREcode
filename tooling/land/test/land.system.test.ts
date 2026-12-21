import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Console, Duration, Effect, Exit, FileSystem, Path, Stream } from 'effect'
import { type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Gates } from '../gates.ts'
import { Land, StepRefused, trunk } from '../jj.ts'
import type { Context } from '../jj.ts'

/**
 * Real jj repositories under a scratch directory, each with a local bare Git remote as `origin` — never the real one.
 * Every test runs the land pipeline itself (the same code `node --run land` runs) and reads jj back to prove what
 * happened. A test spawns a dozen jj processes: 60 s leaves room on a loaded machine, a healthy run takes 1–4 s.
 */
const timeout = 60_000

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], {
        concurrency: 'unbounded',
      })

      return { exitCode: Number(exitCode), output }
    }),
  )

interface Scratch {
  readonly root: string
  readonly repo: string
  readonly bare: string
  readonly env: Record<string, string>
  readonly jj: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>
  readonly git: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner>
  /** The land tool's context: the land workspace is the scratch repo itself. */
  readonly context: Context
}

const run = (
  input: { readonly command: string; readonly cwd: string; readonly env: Record<string, string>; readonly args: ReadonlyArray<string> },
  label: string,
) =>
  Effect.flatMap(exec({ command: input.command, args: input.args, cwd: input.cwd, env: input.env }), result =>
    result.exitCode === 0 ? Effect.succeed(result.output) : Effect.die(new Error(`${label} exited ${result.exitCode}: ${result.output}`)),
  )

/**
 * A colocated jj repo with `main` pushed to a local bare remote, its `@` an empty child of `main`; the pipeline under
 * test runs with the repo as its land workspace.
 */
const scratch = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const repo = path.join(root, 'repo')
    const bare = path.join(root, 'origin.git')
    const configFile = path.join(root, 'jj.toml')
    yield* fs.writeFileString(configFile, '[user]\nname = "Land Test"\nemail = "land@example.invalid"\n')
    const env = { JJ_CONFIG: configFile }
    // Pinned twice: `-R <cwd>` for jj and `-C <cwd>` for git, so a leaked cwd cannot reach another checkout.
    const jj = (cwd: string, args: ReadonlyArray<string>) =>
      run({ command: 'jj', args: ['--no-pager', '--color', 'never', '-R', cwd, ...args], cwd, env }, `jj ${args.join(' ')}`)
    const git = (cwd: string, args: ReadonlyArray<string>) => run({ command: 'git', args: ['-C', cwd, ...args], cwd, env }, `git ${args.join(' ')}`)
    // The bare remote's HEAD names `main` whatever `init.defaultBranch` this machine sets, so a plain clone checks it out.
    yield* run({ command: 'git', args: ['init', '--bare', '--initial-branch=main', bare], cwd: root, env }, 'git init --bare')
    // `-R` needs an existing repository: the one call that creates it runs unpinned, then every call is pinned twice.
    yield* run({ command: 'jj', args: ['--no-pager', '--color', 'never', 'git', 'init', '--colocate', repo], cwd: root, env }, 'jj git init')
    yield* fs.makeDirectory(path.join(repo, 'src'), { recursive: true })
    yield* fs.makeDirectory(path.join(repo, 'docs/reference'), { recursive: true })
    yield* fs.writeFileString(path.join(repo, 'src/app.ts'), 'export const app = 1\n')
    yield* fs.writeFileString(path.join(repo, 'docs/reference/operations.md'), 'ops\n')
    yield* jj(repo, ['describe', '-m', 'chore: base'])
    yield* jj(repo, ['bookmark', 'create', 'main'])
    yield* jj(repo, ['git', 'remote', 'add', 'origin', bare])
    yield* jj(repo, ['git', 'push', '--bookmark', 'main'])
    yield* jj(repo, ['git', 'fetch'])
    yield* jj(repo, ['new'])

    const context: Context = { cwd: repo, root: repo, env, retries: 0, retryDelay: Duration.zero }
    return { root, repo, bare, env, jj, git, context } satisfies Scratch
  })

/** An agent workspace at `main@origin`, the way the lead's tooling creates one. */
const agentWorkspace = (repository: Scratch, name = 'alpha') =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const directory = path.join(repository.root, `agent-${name}`)
    yield* repository.jj(repository.repo, ['workspace', 'add', '--name', name, '--revision', trunk, directory])

    return directory
  })

/** Move origin/main forward from main@origin: a described commit, pushed, then fetched back. */
const moveMain = (repository: Scratch, message: string, changes: ReadonlyArray<{ readonly path: string; readonly content: string }>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* repository.jj(repository.repo, ['new', trunk, '-m', message])
    for (const change of changes) yield* fs.writeFileString(path.join(repository.repo, change.path), change.content)
    yield* repository.jj(repository.repo, ['bookmark', 'set', 'main', '-r', '@'])
    yield* repository.jj(repository.repo, ['git', 'push', '--bookmark', 'main'])
    yield* repository.jj(repository.repo, ['git', 'fetch'])
  })

const tipOfWorkspace = (repository: Scratch, name = 'alpha') =>
  Effect.map(repository.jj(repository.repo, ['log', '-r', `latest(::${name}@ ~ empty())`, '--no-graph', '-T', 'change_id.shortest(12)']), output =>
    output.trim(),
  )

/** A read-only fingerprint of a workspace: ids and diff, never a snapshot of its files. */
const fingerprint = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const head = yield* run(
      {
        command: 'jj',
        args: [
          '--no-pager',
          '--color',
          'never',
          '-R',
          root,
          '--ignore-working-copy',
          'log',
          '-r',
          '@ | @-',
          '--no-graph',
          '-T',
          'change_id ++ " " ++ commit_id ++ " " ++ description.first_line() ++ "\\n"',
        ],
        cwd: root,
        env: {},
      },
      'jj log',
    )
    const diff = yield* run(
      { command: 'jj', args: ['--no-pager', '--color', 'never', '-R', root, '--ignore-working-copy', 'diff', '--stat'], cwd: root, env: {} },
      'jj diff',
    )

    return { head: head.trim(), diff: diff.trim(), marker: yield* fs.exists(path.join(root, 'tooling/land/jj.ts')) }
  })

const describeFailure = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return ''
  return String(exit.cause)
}

describe('land', () => {
  it.live(
    'acts only on the repository it was given, whatever the shell’s directory is',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        // A decoy repository, marked so any write to it is visible. The context's cwd points there, its root does not.
        const decoy = yield* scratch()
        yield* fs.writeFileString(path.join(decoy.repo, 'src/app.ts'), 'export const app = 9\n')
        yield* decoy.jj(decoy.repo, ['describe', '-m', 'chore: decoy marker'])
        const decoyBefore = yield* fingerprint(decoy.repo)

        const prepared = yield* Land.prepareStack({ ...repository.context, cwd: decoy.repo }, 'alpha')
        assert.strictEqual(prepared.stack.length, 1)
        assert.deepStrictEqual(yield* fingerprint(decoy.repo), decoyBefore, 'the repository in the cwd was never touched')
        // The stack is on main@origin in the pinned repository, and the workspace's commit is the one that moved.
        assert.notStrictEqual(
          (yield* repository.jj(repository.repo, ['log', '-r', `${trunk} & ::${prepared.tip.changeId}`, '--no-graph', '-T', 'commit_id.shortest(12)'])).trim(),
          '',
        )
        assert.notStrictEqual(
          (yield* repository.jj(repository.repo, ['log', '-r', prepared.tip.changeId, '--no-graph', '-T', 'commit_id.shortest(12)'])).trim(),
          '',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'refuses a workspace name that belongs to another repository, before any write',
    () =>
      Effect.gen(function* () {
        const repository = yield* scratch()
        const refused = yield* Effect.exit(Land.prepareStack({ ...repository.context, cwd: repository.root }, 'not-a-workspace'))
        assert.isTrue(Exit.isFailure(refused))
        assert.match(describeFailure(refused), /is not a workspace of/u)
        assert.match(yield* repository.jj(repository.repo, ['status']), /working copy has no changes/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'accepts the workspace name `agent:workspace` gives, `agent-<name>` at `agent-<name>`',
    () =>
      Effect.gen(function* () {
        const repository = yield* scratch()
        const path = yield* Path.Path
        yield* repository.jj(repository.repo, ['workspace', 'add', '--name', 'agent-beta', '--revision', trunk, path.join(repository.root, 'agent-beta')])
        yield* agentWorkspace(repository)
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(Land.assertWorkspace(repository.context, 'agent-beta'))))
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(Land.assertWorkspace(repository.context, 'alpha'))))
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'leaves the workspace the suite runs from untouched, even when a land runs inside it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The checkout that contains this test file: when the suite runs from a real workspace, that is the workspace.
        const suiteRoot = path.resolve(import.meta.dirname, '../../..')
        const guarded = yield* fs.exists(path.join(suiteRoot, '.jj', 'repo'))
        if (!guarded) {
          yield* Console.error(`land: ${suiteRoot} is not a jj workspace; the untouched-workspace guard is skipped.`)
          return
        }
        const before = yield* fingerprint(suiteRoot)
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const prepared = yield* Land.prepareStack({ ...repository.context, cwd: suiteRoot, root: repository.repo }, 'alpha')
        yield* Land.checkoutTip({ ...repository.context, cwd: suiteRoot, root: repository.repo }, prepared.tip.changeId)
        assert.deepStrictEqual(yield* fingerprint(suiteRoot), before, 'the suite workspace has no changes, its @ unchanged')
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    "resolves the one shared .jj a workspace's relative repo pointer names",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        assert.strictEqual(yield* Land.sharedJjDirectory({ cwd: repository.repo }), path.join(repository.repo, '.jj'))
        // A secondary workspace's pointer is relative to its own .jj directory, and points at the same repository.
        assert.strictEqual(yield* Land.sharedJjDirectory({ cwd: alpha }), path.join(repository.repo, '.jj'))
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a describe blocked by .git/index.lock fails loudly, then succeeds once the lock is released',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const tip = yield* tipOfWorkspace(repository)
        const lock = path.join(repository.repo, '.git', 'index.lock')
        const readDescription = Effect.map(repository.jj(repository.repo, ['log', '-r', tip, '--no-graph', '-T', 'description.first_line()']), output =>
          output.trim(),
        )
        yield* fs.writeFileString(lock, '')

        // The old shell script ran this with stderr and the exit code thrown away.
        const blocked = yield* Effect.exit(Land.describe(repository.context, tip, 'feat: locked'))
        assert.isTrue(Exit.isFailure(blocked), 'a blocked describe must not report success')
        assert.match(describeFailure(blocked), /index\.lock/)
        assert.strictEqual(yield* readDescription, 'feat: alpha work', 'the blocked describe did not change the description')

        // A transient lock clears: the same write, with retries allowed, verifies the description is really set. The
        // lock goes before the write so nothing here races a timer.
        const withRetries: Context = { ...repository.context, retries: 3, retryDelay: '100 millis' }
        yield* fs.remove(lock)
        yield* Land.describe(withRetries, tip, 'feat: unlocked')
        assert.strictEqual(yield* readDescription, 'feat: unlocked')
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a rebase that leaves the stack off main@origin is refused, and the honest one lands it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const tip = yield* tipOfWorkspace(repository)
        const otherLine = (yield* repository.jj(repository.repo, ['new', 'root()', '-m', 'chore: unrelated line'])).trim()
        const other = (yield* repository.jj(repository.repo, ['log', '-r', '@', '--no-graph', '-T', 'change_id.shortest(12)'])).trim()
        assert.notStrictEqual(other, '')
        assert.notStrictEqual(otherLine, '')

        const refused = yield* Effect.exit(Land.rebaseStack(repository.context, { tip, destination: other }))
        assert.isTrue(Exit.isFailure(refused), 'a stack rebased onto another line is not landed')
        assert.match(describeFailure(refused), /not on main@origin|does not sit on/)

        yield* Land.rebaseStack(repository.context, { tip })
        assert.notStrictEqual(
          (yield* repository.jj(repository.repo, ['log', '-r', `${trunk} & ::${tip}`, '--no-graph', '-T', 'commit_id.shortest(12)'])).trim(),
          '',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'lands the stack, folds the regenerated output into the tip and proves the push with a fresh fetch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])

        const prepared = yield* Land.prepareStack(repository.context, 'alpha')
        assert.strictEqual(prepared.stack.length, 1)
        yield* Land.checkoutTip(repository.context, prepared.tip.changeId)
        yield* fs.writeFileString(path.join(repository.repo, 'docs/reference/operations.md'), '1 operation\n')
        const folded = yield* Land.foldRegeneratedOutput(repository.context, prepared.tip.changeId)
        assert.deepStrictEqual(folded, ['docs/reference/operations.md'])

        yield* Land.setBookmark(repository.context, 'main', prepared.tip.changeId)
        const pushed = yield* Land.pushBookmark(repository.context, 'main')
        assert.strictEqual(pushed.code, 0, pushed.stderr)
        yield* Land.verifyPushed(repository.context, { tip: prepared.tip.changeId })
        assert.strictEqual(yield* Land.gitRemoteMain(repository.context, 'origin'), yield* Land.commitIdOf(repository.context, prepared.tip.changeId))

        // Someone else moved origin/main meanwhile: the push is rejected and the publish check refuses the land.
        yield* repository.jj(repository.repo, ['new', trunk, '-m', 'feat: second local'])
        yield* fs.writeFileString(path.join(repository.repo, 'src/second.ts'), 'export const second = 1\n')
        const second = (yield* repository.jj(repository.repo, ['log', '-r', '@', '--no-graph', '-T', 'change_id.shortest(12)'])).trim()
        yield* Land.setBookmark(repository.context, 'main', second)
        const other = path.join(repository.root, 'other')
        yield* repository.git(repository.root, ['clone', repository.bare, other])
        yield* repository.git(other, ['config', 'user.email', 'other@example.invalid'])
        yield* repository.git(other, ['config', 'user.name', 'other'])
        yield* fs.writeFileString(path.join(other, 'competitor.txt'), 'moved\n')
        yield* repository.git(other, ['add', '-A'])
        yield* repository.git(other, ['commit', '-m', 'chore: competitor moves main'])
        yield* repository.git(other, ['push', 'origin', 'main'])
        const rejected = yield* Land.pushBookmark(repository.context, 'main')
        assert.notStrictEqual(rejected.code, 0, 'the remote moved, so the push cannot succeed')
        const mismatch = yield* Effect.exit(Land.verifyPushed(repository.context, { tip: second }))
        assert.isTrue(Exit.isFailure(mismatch))
        assert.match(describeFailure(mismatch), /PUSH_MISMATCH/)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'refuses to fold regeneration that touched source or a generated-looking path',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const prepared = yield* Land.prepareStack(repository.context, 'alpha')
        const tip = yield* Land.commitIdOf(repository.context, prepared.tip.changeId)
        yield* Land.checkoutTip(repository.context, prepared.tip.changeId)
        assert.strictEqual(yield* Land.commitIdOf(repository.context, '@-'), tip)
        assert.deepStrictEqual(yield* Land.workingCopyDiff(repository.context), [])
        yield* fs.writeFileString(path.join(repository.repo, 'docs/reference/operations.md'), 'regenerated\n')
        yield* fs.writeFileString(path.join(repository.repo, 'src/app.ts'), 'unexpected source change\n')
        yield* fs.writeFileString(path.join(repository.repo, 'pnpm-lock.yaml '), 'not the lockfile\n')
        const refused = yield* Effect.flip(Land.foldRegeneratedOutput(repository.context, prepared.tip.changeId))
        if (!(refused instanceof StepRefused)) return yield* Effect.fail(refused)
        assert.include(refused.detail, 'src/app.ts')
        assert.include(refused.detail, 'pnpm-lock.yaml ')
        assert.strictEqual(yield* Land.commitIdOf(repository.context, prepared.tip.changeId), tip)
        assert.include(yield* Land.workingCopyDiff(repository.context), 'docs/reference/operations.md')
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'refuses a divergent change in the stack before touching main',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/divergent.ts'), 'export const divergent = 1\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: divergent one'])
        const first = (yield* repository.jj(alpha, ['log', '-r', '@', '--no-graph', '-T', 'commit_id'])).trim()
        yield* fs.writeFileString(path.join(alpha, 'src/divergent.ts'), 'export const divergent = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: divergent two'])
        // Keep the rewritten copy reachable, so both commits with one change id are visible: a real divergence.
        yield* repository.git(alpha, ['update-ref', 'refs/heads/pin', first])
        yield* repository.jj(alpha, ['git', 'import'])
        assert.notStrictEqual((yield* repository.jj(alpha, ['log', '-r', 'divergent()', '--no-graph', '-T', 'change_id.shortest(12)'])).trim(), '')

        const refused = yield* Effect.exit(Land.prepareStack(repository.context, 'alpha'))
        assert.isTrue(Exit.isFailure(refused))
        assert.match(Exit.isFailure(refused) ? String(refused.cause) : '', /divergent/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'resolves a generated-only conflict by taking main@origin’s copy in every commit',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'docs/reference/operations.md'), 'ops\nstack row\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha adds a row'])
        // main regenerates the same file: any stack conflicts on it, and merging by hand is never the answer.
        yield* moveMain(repository, 'chore: regenerate', [{ path: 'docs/reference/operations.md', content: 'ops\nmain row\n' }])

        const prepared = yield* Land.prepareStack(repository.context, 'alpha')
        assert.deepStrictEqual(prepared.restored, ['docs/reference/operations.md'])
        assert.deepStrictEqual(yield* Land.conflictedCommits(repository.context, `${trunk}..${prepared.tip.changeId}`), [])
        assert.strictEqual(
          (yield* repository.jj(repository.repo, ['file', 'show', '-r', prepared.tip.changeId, 'docs/reference/operations.md'])).trim(),
          'ops\nmain row',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'stops on a real source conflict and names the file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha edits app'])
        yield* moveMain(repository, 'chore: main edits app', [{ path: 'src/app.ts', content: 'export const app = 3\n' }])

        const refused = yield* Effect.exit(Land.prepareStack(repository.context, 'alpha'))
        assert.isTrue(Exit.isFailure(refused))
        assert.match(String(refused), /conflict/u)
        assert.match(String(refused), /src\/app\.ts/u)
        assert.strictEqual(Land.changeIdOf(repository.context, 'main') !== undefined, true)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'refuses a stack whose commit has no Conventional Commit title',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'wip'])
        const refused = yield* Effect.exit(Land.prepareStack(repository.context, 'alpha'))
        assert.isTrue(Exit.isFailure(refused))
        assert.match(String(refused), /Conventional Commit/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    're-reads main@origin after the gates, rebases onto the moved tip and reuses what the move did not touch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const prepared = yield* Land.prepareStack(repository.context, 'alpha')
        yield* Land.checkoutTip(repository.context, prepared.tip.changeId)
        const since = yield* Land.mainAtOrigin(repository.context)

        // Nothing landed while the gates ran: the refresh reads the base again and moves nothing.
        const still = yield* Land.refetchBase(repository.context, { tip: prepared.tip.changeId, since })
        assert.isFalse(still.moved)
        assert.deepStrictEqual(still.changed, [])
        assert.strictEqual(still.base, since)

        // Someone lands a docs-only commit meanwhile. `moveMain` takes the working copy, so put it back on the tip first.
        yield* moveMain(repository, 'docs: a note lands first', [{ path: 'docs/notes.md', content: 'note\n' }])
        yield* Land.checkoutTip(repository.context, prepared.tip.changeId)
        const moved = yield* Land.refetchBase(repository.context, { tip: prepared.tip.changeId, since })
        assert.isTrue(moved.moved)
        assert.deepStrictEqual(moved.changed, ['docs/notes.md'])
        assert.strictEqual(moved.base, yield* Land.mainAtOrigin(repository.context))

        // The stack sits on the new tip, and so does the empty working copy the regeneration folds through.
        const parent = (yield* repository.jj(repository.repo, ['log', '-r', `${prepared.tip.changeId}-`, '--no-graph', '-T', 'commit_id'])).trim()
        assert.strictEqual(parent, moved.base)
        const tipCommit = yield* Land.commitIdOf(repository.context, prepared.tip.changeId)
        assert.strictEqual((yield* repository.jj(repository.repo, ['log', '-r', '@-', '--no-graph', '-T', 'commit_id'])).trim(), tipCommit)
        assert.deepStrictEqual(yield* Land.conflictedCommits(repository.context, `${trunk}..${prepared.tip.changeId}`), [])

        // And the gate runner reruns exactly the one gate that reads docs: the other seven results survive the move.
        const declared = Gates.gateList({ regen: true, budgetRange: { base: moved.base, tip: tipCommit } })
        const previous = declared.map(gate => ({ name: gate.name, ok: true, millis: 1_000, detail: '' }))
        const reuse = Gates.reusable({ previous, movedPaths: moved.changed, declared })
        assert.deepStrictEqual(reuse.rerun, ['regen'])
        assert.strictEqual(reuse.kept.length, declared.length - 1)
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
  it.live(
    'leaves no `wip` commit behind when a gate fails, so the next run lands',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = yield* scratch()
        // The owner's own template: every `jj new` the land makes would be described "wip" if it leaked in.
        yield* fs.writeFileString(repository.env.JJ_CONFIG ?? '', `[templates]\nnew_description = '"wip"'\n`, { flag: 'a' })
        const alpha = yield* agentWorkspace(repository)
        yield* fs.writeFileString(path.join(alpha, 'src/app.ts'), 'export const app = 2\n')
        yield* repository.jj(alpha, ['describe', '-m', 'feat: alpha work'])
        const context: Context = { ...repository.context, cwd: alpha, root: alpha }

        const first = yield* Land.prepareStack(context, 'alpha')
        yield* Land.checkoutTip(context, first.tip.changeId)
        // The regeneration refuses here, before any fold: the run ends with its own checkout still in place.
        yield* Land.releaseOwnCheckout(context, yield* Land.changeIdOf(context, '@'))

        const second = yield* Land.prepareStack(context, 'alpha')
        assert.strictEqual(second.tip.changeId, first.tip.changeId)
        yield* Land.checkoutTip(context, second.tip.changeId)
        yield* Land.foldRegeneratedOutput(context, second.tip.changeId)
        yield* Land.setBookmark(context, 'main', second.tip.changeId)
        yield* Land.pushBookmark(context, 'main')
        yield* Land.verifyPushed(context, { tip: second.tip.changeId })
        const leftovers = yield* repository.jj(alpha, ['log', '--no-graph', '-r', 'all() ~ ::main@origin', '-T', 'description.first_line() ++ "\\n"'])
        assert.notInclude(leftovers, 'wip')
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
