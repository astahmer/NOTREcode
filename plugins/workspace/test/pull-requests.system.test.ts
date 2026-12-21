import { assert, describe, it } from '@effect/vitest'
import { SecretNotFound, type SecretsShape, Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, FileSystem, Layer, Path, Redacted } from 'effect'
import type { HttpClient } from 'effect/http'
import { workspacesCreate } from '../src/contracts.ts'
import { threadPullRequestList, threadPullRequestOpen } from '../src/pull-request-contracts.ts'
import { decodeGitHubPulls, replayGitHub } from './github-replay.ts'
import { initRepo, services } from './harness.ts'
import { workspaceKernel } from './harness.ts'

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return decodeGitHubPulls(yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'github-pulls.json')))
})

const token: SecretsShape = { resolve: () => Effect.succeed(Redacted.make('fixture-token-never-printed')) }
const missingToken: SecretsShape = {
  resolve: ref => Effect.fail(new SecretNotFound({ ref, variable: 'NOTRECODE_SECRET_GITHUB', message: 'not set', hint: 'notre secrets set GITHUB' })),
}

const withSecrets = (secrets: SecretsShape) => Layer.merge(services, Layer.succeed(Secrets, secrets))

/**
 * A thread workspace on a repository with a GitHub origin, one described change and its bookmark pushed as `topic`:
 * the state a thread is in just before its pull request is opened.
 */
const publishable = (
  options: { readonly secret?: string; readonly http?: HttpClient.HttpClient; readonly withRemote?: boolean; readonly template?: string } = {},
) =>
  Effect.gen(function* () {
    const { root, jj } = yield* initRepo
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (options.withRemote !== false) yield* jj.text(['git', 'remote', 'add', 'origin', 'git@github.com:example/project.git'], { cwd: root })
    const kernelOptions: Parameters<typeof workspaceKernel>[0] =
      options.secret === undefined ? {} : { pullRequests: { secret: options.secret, apiBase: 'https://api.github.com', http: options.http } }
    const kernel = yield* workspaceKernel(kernelOptions)
    const workspace = yield* kernel.invoke(workspacesCreate, { thread: 'pr', project: root })
    yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'thread work\n')
    if (options.template !== undefined) {
      yield* fs.makeDirectory(path.join(workspace.path, '.github'), { recursive: true })
      yield* fs.writeFileString(path.join(workspace.path, '.github', 'pull_request_template.md'), options.template)
    }
    yield* jj.text(['describe', '-m', 'Publish the thread change'], { cwd: workspace.path })
    yield* jj.text(['new'], { cwd: workspace.path })
    yield* jj.text(['bookmark', 'create', 'topic', '-r', '@-'], { cwd: workspace.path })

    return { kernel, workspace }
  })

describe.concurrent('thread pull requests', () => {
  it.live(
    'opens then lists a pull request for the thread workspace against the recorded fixture',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client })
        const opened = yield* kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish the thread change', confirm: true })
        assert.strictEqual(opened.number, 7)
        assert.strictEqual(opened.url, 'https://github.com/example/project/pull/7')
        assert.strictEqual(opened.head, 'topic')
        assert.deepStrictEqual(
          recording.posted.map(post => post.body),
          [''],
        )
        assert.deepStrictEqual(recording.requests, [
          'GET https://api.github.com/repos/example/project/pulls?state=open&per_page=50&head=example%3Atopic',
          'POST https://api.github.com/repos/example/project/pulls',
        ])
        const listed = yield* kernel.invoke(threadPullRequestList, { thread: 'pr' })
        assert.deepStrictEqual(
          listed.pullRequests.map(pullRequest => pullRequest.number),
          [7],
        )
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'starts a pull request opened without a body from the workspace pull request template',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const template = '## TL;DR\n\n**Why:**\n\n**How:**\n'
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client, template })
        yield* kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish the thread change', confirm: true })
        assert.deepStrictEqual(recording.posted, [{ title: 'Publish the thread change', body: template, head: 'topic', base: 'main' }])
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'sends a given body as written even when the workspace has a template',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client, template: '## TL;DR\n' })
        yield* kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish', body: 'Written by hand.', confirm: true })
        assert.deepStrictEqual(
          recording.posted.map(post => post.body),
          ['Written by hand.'],
        )
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'refuses a second pull request for one branch and names the one already open',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client })
        yield* kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish the thread change', confirm: true })
        const refused = yield* Effect.result(kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish again', confirm: true }))
        if (refused._tag !== 'Failure') assert.fail('a second open must refuse')
        assert.include(refused.failure.message, 'already has an open pull request (https://github.com/example/project/pull/7)')
        assert.include(refused.failure.hint, 'never opens a second pull request')
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'refuses uncommitted changes before any request and names the snapshot command',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, workspace } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client })
        yield* fs.writeFileString(path.join(workspace.path, 'dirty.txt'), 'uncommitted\n')
        const refused = yield* Effect.result(kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish the thread change', confirm: true }))
        if (refused._tag !== 'Failure') assert.fail('a dirty workspace must refuse')
        assert.strictEqual(refused.failure.message, 'The workspace has uncommitted changes.')
        assert.include(refused.failure.hint, 'notre workspaces snapshot')
        assert.deepStrictEqual(recording.requests, [])
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'refuses a workspace with no GitHub origin and names the git command',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: replayGitHub(yield* fixture).client, withRemote: false })
        const refused = yield* Effect.result(kernel.invoke(threadPullRequestList, { thread: 'pr' }))
        if (refused._tag !== 'Failure') assert.fail('a workspace without a GitHub origin must refuse')
        assert.strictEqual(refused.failure.message, 'This workspace has no GitHub origin remote.')
        assert.include(refused.failure.hint, 'git remote add origin')
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'is off by default: without a configured secret it refuses with the config command',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* publishable()
        const refused = yield* Effect.result(kernel.invoke(threadPullRequestOpen, { thread: 'pr', title: 'Publish the thread change', confirm: true }))
        if (refused._tag !== 'Failure') assert.fail('an unconfigured installation must refuse')
        assert.include(refused.failure.message, 'publishing is off')
        assert.include(refused.failure.hint, 'notre config set workspace.pullRequests.secret secret:GITHUB')
      }).pipe(Effect.provide(withSecrets(token))),
    30_000,
  )

  it.live(
    'refuses a missing token before any request and names the secrets command',
    () =>
      Effect.gen(function* () {
        const recording = replayGitHub(yield* fixture)
        const { kernel } = yield* publishable({ secret: 'secret:GITHUB', http: recording.client })
        const refused = yield* Effect.result(kernel.invoke(threadPullRequestList, { thread: 'pr' }))
        if (refused._tag !== 'Failure') assert.fail('a missing token must refuse')
        assert.include(refused.failure.message, 'secret:GITHUB is not set')
        assert.include(refused.failure.hint, 'notre secrets set GITHUB')
        assert.deepStrictEqual(recording.requests, [])
      }).pipe(Effect.provide(withSecrets(missingToken))),
    30_000,
  )
})
