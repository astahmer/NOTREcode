import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The release job signs with `secrets.NOTRECODE_RELEASE_SIGNING_KEY` on a self-hosted runner whose only label is
 * `maocode-release` (`vars.RELEASE_RUNNER`). Any other workflow that names the label or the variable could put its own
 * steps on that machine, so only `release-cli.yml` may, and its job refuses forks and other repositories.
 */
const releaseWorkflow = 'release-cli.yml'
const reserved = ['maocode-release', 'RELEASE_RUNNER']

/** The workflows besides the release one that name a reserved word, with the words each names. */
const leaks = (workflows: ReadonlyArray<{ readonly file: string; readonly text: string }>) =>
  workflows
    .filter(workflow => workflow.file !== releaseWorkflow)
    .map(workflow => ({ file: workflow.file, names: reserved.filter(word => workflow.text.includes(word)) }))
    .filter(leak => leak.names.length > 0)

const workflowsDir = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.join(new URL('../../../', import.meta.url).pathname, '.github', 'workflows')
})

const readWorkflows = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* workflowsDir
  const files = (yield* fs.readDirectory(dir)).filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))
  return yield* Effect.forEach(files, file => Effect.map(fs.readFileString(path.join(dir, file)), text => ({ file, text })))
})

describe('the release runner', () => {
  it('names a workflow that reaches for the release label or variable', () => {
    assert.deepStrictEqual(
      leaks([
        { file: releaseWorkflow, text: 'runs-on: ${{ vars.RELEASE_RUNNER }}' },
        { file: 'ci.yml', text: 'runs-on: [self-hosted, maocode-release]' },
        { file: 'nightly.yml', text: 'runs-on: ${{ vars.RELEASE_RUNNER }}' },
        { file: 'docs.yml', text: 'runs-on: ubuntu-24.04' },
      ]),
      [
        { file: 'ci.yml', names: ['maocode-release'] },
        { file: 'nightly.yml', names: ['RELEASE_RUNNER'] },
      ],
    )
  })

  it.effect('only release-cli.yml routes a job to it', () =>
    Effect.gen(function* () {
      const workflows = yield* readWorkflows
      assert.isTrue(workflows.some(workflow => workflow.file === releaseWorkflow))
      assert.deepStrictEqual(leaks(workflows), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('release-cli.yml runs on no pull request and refuses forks and other repositories', () =>
    Effect.gen(function* () {
      const workflows = yield* readWorkflows
      const release = workflows.find(workflow => workflow.file === releaseWorkflow)?.text ?? ''
      assert.notMatch(release, /^\s*pull_request(_target)?\s*:/m)
      assert.include(release, "if: github.event.repository.fork == false && github.repository == 'astahmer/notrecode'")
      assert.include(release, 'runs-on: ${{ vars.RELEASE_RUNNER')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // docs/start/windows.md prints `irm <bucket>/cli/windows.ps1 | iex`: the mirror step is the only thing that puts the file
  // there, so a release that skips it leaves the one Windows line answering 404.
  it.effect('release-cli.yml mirrors both one-line installers to the release bucket', () =>
    Effect.gen(function* () {
      const workflows = yield* readWorkflows
      const release = workflows.find(workflow => workflow.file === releaseWorkflow)?.text ?? ''
      assert.include(release, 'aws s3 cp "deploy/install/install.sh" "s3://${R2_BUCKET}/${key}"')
      assert.include(release, 'aws s3 cp "deploy/install/windows.ps1" "s3://${R2_BUCKET}/${key}"')
      assert.include(release, '"cli/windows.ps1"')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
