import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { vcsGraphPlugin } from '@notrecode/workspace'
import { PullRequestProviderMissing, vcsPullRequestList, vcsPullRequestRefs } from '@notrecode/workspace/vcs-source-contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workstreamGithubPlugin } from '../src/index.ts'
import { pullRequestRefKind } from '../src/pull-request-refs.ts'

/**
 * Slice 5 of the code viewer (plans/work/code-viewer.md): `vcs.pullRequest.refs` against real git and jj. A bare
 * repository stands in for GitHub's git side (it serves `refs/pull/7/head` like GitHub does), `url.<bare>.insteadOf`
 * sends the remote's github.com URL there, and a fake `gh` answers `pr view`. Nothing reaches the network.
 */

/** No user config: a template or identity on the host must not change what git and jj record. */
const environment = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_CONFIG_NOSYSTEM: '1',
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
  JJ_CONFIG: '/dev/null',
}

const decodeCalls = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ calls: Schema.Array(Schema.Array(Schema.String)) })))

const githubUrl = 'https://github.com/acme/widget.git'

/**
 * Until the vcs builder registers `vcs.pullRequest.refs` (and the leftovers seams load beside it), this plugin defines
 * whichever of them the kernel lacks, with the shared `default` that refuses, so the GitHub impl is what answers.
 */
const basePlugin = (registered: ReadonlySet<string>) =>
  definePlugin({
    id: 'pull-request-base',
    version: '1.0.0',
    operations: [...(registered.has(vcsPullRequestRefs.id) ? [] : [vcsPullRequestRefs]), leftoversScan, leftoversReap, toolsExposed],
    setup: Effect.succeed([
      ...(registered.has(vcsPullRequestRefs.id)
        ? []
        : [
            contribute(vcsPullRequestRefs).impl({
              name: 'default',
              strength: 'default',
              run: () => Effect.fail(new PullRequestProviderMissing({ message: 'no forge plugin', hint: 'enable one' })),
            }),
          ]),
      contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    ]),
  })

const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  })

/** Runs a command in `cwd` and returns its trimmed stdout; a non-zero exit fails the test with its stderr. */
const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: 'ignore', env: environment, extendEnv: true }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(Number(exitCode), 0, `${command} ${args.join(' ')}: ${stderr}`)

      return stdout.trim()
    }),
  )

/** Whether `ref` resolves in the repository at `cwd`. */
const hasRef = (cwd: string, ref: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make('git', ['rev-parse', '--verify', '--quiet', ref], {
          cwd,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          env: environment,
          extendEnv: true,
        }),
      )

      return Number(yield* handle.exitCode) === 0
    }),
  )

/** What `gh pr view --json` prints for one pull request of acme/widget. */
const pullJson = (number: number, head: string, base: string, state = 'OPEN') => ({
  number,
  title: `Pull request ${number}`,
  url: `https://github.com/acme/widget/pull/${number}`,
  state,
  author: { login: 'mona' },
  isCrossRepository: false,
  headRefName: `feature-${number}`,
  baseRefName: 'main',
  headRefOid: head,
  baseRefOid: base,
  headRepository: { name: 'widget' },
  headRepositoryOwner: { login: 'acme' },
})

/**
 * The scene: a bare "GitHub" repository with `main` and `refs/pull/7/head` (one commit past main), a seed checkout that
 * pushes to it, a fake gh, a scratch home, and a kernel with the VCS graph and this plugin.
 */
const scene = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pr-refs-' })
  const bare = path.join(scratch, 'widget.git')
  const seed = path.join(scratch, 'seed')
  yield* run('git', ['init', '--bare', '-b', 'main', bare], scratch)
  yield* run('git', ['init', '-b', 'main', seed], scratch)
  const commit = (file: string, body: string, message: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(seed, file), body)
      yield* run('git', ['add', '-A'], seed)
      yield* run('git', ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], seed)
      return yield* run('git', ['rev-parse', 'HEAD'], seed)
    })
  const base = yield* commit('README.md', 'base\n', 'base')
  yield* run('git', ['push', bare, 'main:refs/heads/main'], seed)
  yield* run('git', ['checkout', '-b', 'feature-7'], seed)
  const head = yield* commit('feature.txt', 'feature\n', 'feat: widgets')
  // GitHub serves a pull request's head under refs/pull/<n>/head; the bare repository holds it the same way.
  yield* run('git', ['push', bare, 'feature-7:refs/pull/7/head'], seed)
  yield* run('git', ['checkout', 'main'], seed)

  const ghState = path.join(scratch, 'gh-state.json')
  const writeGh = (pulls: Readonly<Record<string, ReturnType<typeof pullJson>>>) =>
    fs.writeFileString(ghState, JSON.stringify({ repo: 'acme/widget', signedOut: false, pulls, calls: [] }))
  /** Makes every later gh call fail: signed out, or with the text gh prints. */
  const breakGh = (how: { readonly signedOut?: boolean; readonly says?: string }) =>
    fs.writeFileString(ghState, JSON.stringify({ repo: 'acme/widget', signedOut: false, ...how, pulls: {}, calls: [] }))
  /** The arguments of every gh call since the state was last written. */
  const ghCalls = Effect.map(fs.readFileString(ghState), text => decodeCalls(text).calls)
  yield* writeGh({ 7: pullJson(7, head, base), 8: pullJson(8, 'c'.repeat(40), base) })
  const script = yield* path.fromFileUrl(new URL('./fixtures/fake-gh-pr.mjs', import.meta.url))

  /** A checkout whose `origin` names github.com, rewritten to the bare repository by its own config. */
  const pointAtGithub = (checkout: string) =>
    Effect.gen(function* () {
      yield* run('git', ['remote', 'set-url', 'origin', githubUrl], checkout)
      yield* run('git', ['config', `url.${bare}.insteadOf`, githubUrl], checkout)
    })
  const gitClone = path.join(scratch, 'clone')
  yield* run('git', ['clone', '--quiet', bare, gitClone], scratch)
  yield* pointAtGithub(gitClone)

  const home = path.join(scratch, 'home')
  const jj = yield* executable('jj')
  const git = yield* executable('git')
  const graph = vcsGraphPlugin({ command: jj, git: { command: git }, environment })
  const registered = new Set((graph.operations ?? []).map(operation => operation.id))
  const kernel = yield* makeKernel([
    basePlugin(registered),
    graph,
    runsPlugin(),
    workstreamPlugin(),
    workstreamGithubPlugin({ repo: 'acme/widget', command: globalThis.process.execPath, args: [script, '--state', ghState] }),
  ]).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: path.join(scratch, 'kernel.db') }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })),
      ),
    ),
  )

  return { fs, path, scratch, bare, seed, base, head, commit, writeGh, breakGh, ghCalls, pointAtGithub, gitClone, kernel, jj }
})

const scenario = <A, E>(
  body: (s: Effect.Success<typeof scene>) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>,
) => Effect.flatMap(scene, body).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('vcs.pullRequest.refs on GitHub', () => {
  it.effect('fetches the head and the base into refs/pr/<n>/ and answers the merge base', () =>
    scenario(({ kernel, gitClone, head, base }) =>
      Effect.gen(function* () {
        const answer = yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 7 })
        assert.strictEqual(answer.vcs, 'git')
        assert.deepStrictEqual(
          [answer.pullRequest.headRef, answer.pullRequest.baseRef, answer.pullRequest.state, answer.pullRequest.author],
          ['refs/pr/7/head', 'refs/pr/7/base', 'open', 'mona'],
        )
        assert.deepStrictEqual([answer.pullRequest.headCommitId, answer.pullRequest.baseCommitId, answer.pullRequest.mergeBaseCommitId], [head, base, base])
        assert.strictEqual(yield* run('git', ['rev-parse', 'refs/pr/7/head'], gitClone), head, 'the head landed in the repository')
        assert.isFalse(yield* hasRef(gitClone, 'refs/heads/feature-7'), 'no branch was created')
      }),
    ),
  )

  it.effect('keeps the merge base at the fork point after the base branch moves on', () =>
    scenario(({ kernel, gitClone, seed, bare, base, commit }) =>
      Effect.gen(function* () {
        const advanced = yield* commit('CHANGELOG.md', 'later\n', 'chore: later on main')
        yield* run('git', ['push', bare, 'main:refs/heads/main'], seed)
        const answer = yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 7 })
        assert.strictEqual(answer.pullRequest.baseCommitId, advanced, 'the base ref is the branch tip')
        assert.strictEqual(answer.pullRequest.mergeBaseCommitId, base, 'the merge base is where the head forked')
      }),
    ),
  )

  it.effect('refuses a pull request the remote serves no ref for, and one GitHub does not know, with hints', () =>
    scenario(({ kernel, gitClone }) =>
      Effect.gen(function* () {
        const unfetchable = yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 8 }).pipe(Effect.flip)
        assert.strictEqual(unfetchable._tag, 'PullRequestUnfetchable')
        if (unfetchable._tag === 'PullRequestUnfetchable') assert.include(unfetchable.hint, '--remote upstream')
        const missing = yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 9 }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'PullRequestNotFound')
        if (missing._tag === 'PullRequestNotFound') assert.include(missing.hint, 'gh pr list --repo acme/widget')
      }),
    ),
  )

  it.effect("lists a closed pull request's refs as a leftover and deletes them on reap", () =>
    scenario(({ kernel, gitClone, head, base, writeGh }) =>
      Effect.gen(function* () {
        yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 7 })
        const open = yield* kernel.invoke(leftoversScan, { kind: pullRequestRefKind, olderThanDays: 7, project: null })
        assert.deepStrictEqual(open, [], 'an open pull request read today is no leftover')

        yield* writeGh({ 7: pullJson(7, head, base, 'CLOSED') })
        yield* kernel.invoke(vcsPullRequestRefs, { root: gitClone, number: 7 })
        const closed = yield* kernel.invoke(leftoversScan, { kind: pullRequestRefKind, olderThanDays: 7, project: null })
        assert.deepStrictEqual(
          closed.map(row => [row.kind, row.removable]),
          [[pullRequestRefKind, true]],
        )

        const outcomes = yield* kernel.invoke(leftoversReap, { kind: pullRequestRefKind, ids: closed.map(row => row.id), olderThanDays: 7, project: null })
        assert.deepStrictEqual(
          outcomes.map(outcome => outcome.removed),
          [true],
        )
        assert.isFalse(yield* hasRef(gitClone, 'refs/pr/7/head'), 'the head ref is gone')
        assert.isFalse(yield* hasRef(gitClone, 'refs/pr/7/base'), 'the base ref is gone')
        assert.deepStrictEqual(yield* kernel.invoke(leftoversScan, { kind: pullRequestRefKind, olderThanDays: 7, project: null }), [], 'the ledger forgot it')
      }),
    ),
  )

  it.effect('reads a pull request into a colocated jj repository', () =>
    scenario(({ kernel, scratch, path, bare, head, base, jj, pointAtGithub }) =>
      Effect.gen(function* () {
        const checkout = path.join(scratch, 'jj-clone')
        yield* run(jj, ['git', 'clone', '--colocate', bare, checkout], scratch)
        yield* pointAtGithub(checkout)
        const answer = yield* kernel.invoke(vcsPullRequestRefs, { root: checkout, number: 7 })
        assert.strictEqual(answer.vcs, 'jj')
        assert.deepStrictEqual([answer.pullRequest.headCommitId, answer.pullRequest.mergeBaseCommitId], [head, base])
        assert.strictEqual(yield* run('git', ['rev-parse', 'refs/pr/7/head'], checkout), head)
      }),
    ),
  )
})

/** A token as GitHub prints them, put together here so no scanner takes the test for a leak. */
const token = `gho_${'a1B2'.repeat(9)}`

describe('vcs.pullRequest.list on GitHub', () => {
  it.effect('lists the open pull requests of the repository a folder belongs to, and the closed ones when asked', () =>
    scenario(({ kernel, gitClone, writeGh, head, base }) =>
      Effect.gen(function* () {
        yield* writeGh({ 7: pullJson(7, head, base), 8: pullJson(8, head, base, 'MERGED'), 9: pullJson(9, head, base, 'CLOSED') })
        const open = yield* kernel.invoke(vcsPullRequestList, { root: gitClone })
        assert.deepStrictEqual([open.repository, open.truncated], ['acme/widget', false])
        assert.deepStrictEqual(open.pullRequests, [
          {
            number: 7,
            title: 'Pull request 7',
            url: 'https://github.com/acme/widget/pull/7',
            state: 'open',
            draft: false,
            author: 'mona',
            headName: 'feature-7',
            review: null,
            updatedAt: Date.UTC(2026, 11, 20, 10),
          },
        ])
        const closed = yield* kernel.invoke(vcsPullRequestList, { root: gitClone, state: 'closed' })
        assert.deepStrictEqual(
          closed.pullRequests.map(pull => [pull.number, pull.state]),
          [
            [8, 'merged'],
            [9, 'closed'],
          ],
        )
      }),
    ),
  )

  it.effect('asks GitHub once for every reader within thirty seconds, then again', () =>
    scenario(({ kernel, gitClone, ghCalls }) =>
      Effect.gen(function* () {
        const read = kernel.invoke(vcsPullRequestList, { root: gitClone })
        const first = yield* read
        yield* Effect.all([read, read], { concurrency: 'unbounded' })
        assert.strictEqual((yield* ghCalls).length, 1, 'three readers, one call')
        yield* TestClock.adjust('31 seconds')
        const later = yield* read
        assert.strictEqual((yield* ghCalls).length, 2)
        assert.isAbove(later.readAt, first.readAt, 'the page says how old its list is')
      }),
    ),
  )

  it.effect('says when there are more than it lists', () =>
    scenario(({ kernel, gitClone, writeGh, head, base }) =>
      Effect.gen(function* () {
        yield* writeGh(Object.fromEntries(Array.from({ length: 51 }, (_, index) => [String(index + 1), pullJson(index + 1, head, base)])))
        const answer = yield* kernel.invoke(vcsPullRequestList, { root: gitClone })
        assert.deepStrictEqual([answer.pullRequests.length, answer.truncated], [50, true])
      }),
    ),
  )

  it.effect('signed out: one next step, and the next read after signing in works at once', () =>
    scenario(({ kernel, gitClone, breakGh, writeGh, head, base }) =>
      Effect.gen(function* () {
        yield* breakGh({ signedOut: true })
        const refused = yield* kernel.invoke(vcsPullRequestList, { root: gitClone }).pipe(Effect.flip)
        assert.strictEqual(refused._tag, 'PullRequestForgeFailed')
        if (refused._tag === 'PullRequestForgeFailed') assert.include(refused.hint, 'gh auth login')
        yield* writeGh({ 7: pullJson(7, head, base) })
        const answer = yield* kernel.invoke(vcsPullRequestList, { root: gitClone })
        assert.strictEqual(answer.pullRequests.length, 1, 'a refusal is not kept')
      }),
    ),
  )

  it.effect('a token in what gh or the remote says reaches no error', () =>
    scenario(({ kernel, gitClone, breakGh }) =>
      Effect.gen(function* () {
        yield* breakGh({ says: `HTTP 500 for https://mona:${token}@api.github.com, Authorization: token ${token}` })
        const failed = yield* kernel.invoke(vcsPullRequestList, { root: gitClone }).pipe(Effect.flip)
        assert.strictEqual(failed._tag, 'PullRequestForgeFailed')
        assert.include(JSON.stringify(failed), 'HTTP 500', 'the reason stays')
        assert.notInclude(JSON.stringify(failed), token)
        yield* run('git', ['remote', 'set-url', 'origin', `https://mona:${token}@gitlab.com/acme/widget.git`], gitClone)
        const elsewhere = yield* kernel.invoke(vcsPullRequestList, { root: gitClone }).pipe(Effect.flip)
        assert.include(JSON.stringify(elsewhere), 'is not a GitHub repository')
        assert.notInclude(JSON.stringify(elsewhere), token)
      }),
    ),
  )
})
