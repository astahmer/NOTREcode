import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem } from 'effect'
import { watchtowerDiff, watchtowerReport, watchtowerScan } from '../src/contracts.ts'
import { watchtowerPlugin } from '../src/index.ts'
import { database, gitIn, temporaryDirectory } from './harness.ts'

/**
 * Real git: one repository is watched through its URL (cloned into the watchtower cache, then fetched), the other as a
 * local checkout read in place. Each git command is a process, so the test sets its own timeout.
 */
describe('watchtower scan over git', () => {
  it.live(
    'clones, fetches and reads two repositories, lists new commits and features, and never writes to a local checkout',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* temporaryDirectory
        const configFile = `${root}/gitconfig`
        yield* fs.writeFileString(configFile, '')
        const remote = `${root}/remote`
        const local = `${root}/local`
        const home = `${root}/home`
        yield* Effect.forEach([remote, local, home], directory => fs.makeDirectory(directory), { discard: true })
        const inRemote = gitIn({ cwd: remote, configFile })
        const inLocal = gitIn({ cwd: local, configFile })
        const commit = (git: typeof inRemote, directory: string) => (file: string, content: string, subject: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${directory}/${file}`, content)
            yield* git(['add', '-A'])
            yield* git(['commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', subject])
          })
        const commitRemote = commit(inRemote, remote)
        const commitLocal = commit(inLocal, local)

        yield* inRemote(['init', '--quiet', '-b', 'main'])
        yield* commitRemote('README.md', '# Remote\n\n## Usage\n', 'chore: initial')
        yield* inLocal(['init', '--quiet', '-b', 'main'])
        yield* commitLocal('README.md', '# Local\n\n## Skills\n', 'chore: initial')
        // A clone killed by the command timeout leaves the cache directory behind without `.git`; the next scan must
        // clone into it instead of failing on a directory git will not write into.
        yield* fs.makeDirectory(`${home}/watchtower/sources/remote`, { recursive: true })
        yield* fs.writeFileString(`${home}/watchtower/sources/remote/leftover.txt`, 'left by an interrupted clone')

        const kernel = yield* makeKernel([
          watchtowerPlugin({
            home,
            maxCommits: 10,
            sources: [
              { id: 'remote', name: 'Remote', repo: `file://${remote}` },
              { id: 'local', name: 'Local', localPath: local },
            ],
          }),
        ])

        const first = yield* kernel.invoke(watchtowerScan, {})
        const firstRemote = first.sources.find(source => source.sourceId === 'remote')
        const firstLocal = first.sources.find(source => source.sourceId === 'local')
        assert.deepStrictEqual(firstRemote?.warnings, [])
        assert.isTrue(yield* fs.exists(`${home}/watchtower/sources/remote/.git`), 'cloned into the cache under the home')
        assert.deepStrictEqual(
          firstRemote?.commits.map(entry => entry.subject),
          ['chore: initial'],
        )
        assert.isNull(firstRemote?.previousHead)
        assert.match(firstLocal?.head ?? '', /^[0-9a-f]{40}$/)

        const report = yield* kernel.invoke(watchtowerReport, {})

        yield* commitRemote('README.md', '# Remote\n\n## Usage\n\n## MCP servers\n', 'feat: add MCP servers')
        yield* commitRemote('docs.md', 'x', 'fix: typo')
        yield* commitLocal('notes.md', 'x', 'docs: notes')
        const localHead = firstLocal?.head ?? ''

        const second = yield* kernel.invoke(watchtowerScan, {})
        const secondRemote = second.sources.find(source => source.sourceId === 'remote')
        const secondLocal = second.sources.find(source => source.sourceId === 'local')
        assert.deepStrictEqual(
          secondRemote?.commits.map(entry => entry.subject),
          ['fix: typo', 'feat: add MCP servers'],
          'only commits since the previous scan, newest first',
        )
        assert.strictEqual(secondRemote?.previousHead, firstRemote?.head)
        assert.deepStrictEqual(secondRemote?.featuresAdded, ['mcp-client'])
        assert.deepStrictEqual(
          secondLocal?.commits.map(entry => entry.subject),
          ['docs: notes'],
        )
        assert.strictEqual(secondLocal?.previousHead, localHead)
        assert.isFalse(yield* fs.exists(`${home}/watchtower/sources/local`), 'a local checkout is never cloned or fetched')

        const third = yield* kernel.invoke(watchtowerScan, { offline: true })
        assert.deepStrictEqual(
          third.sources.map(source => source.commits.length),
          [0, 0],
          'no new commits: nothing listed',
        )

        const diff = yield* kernel.invoke(watchtowerDiff, {})
        assert.strictEqual(diff.sinceReportId, report.reportId)
        const remoteDiff = diff.sources.find(source => source.sourceId === 'remote')
        assert.deepStrictEqual(
          remoteDiff?.commits.map(entry => entry.subject),
          ['fix: typo', 'feat: add MCP servers'],
          'commits of every scan since the report, once each',
        )
        assert.strictEqual(remoteDiff?.fromHead, firstRemote?.head)
        assert.deepStrictEqual(remoteDiff?.featuresAdded, ['mcp-client'])
        assert.deepStrictEqual(
          diff.statusChanges.filter(change => change.projectId === 'remote'),
          [{ featureId: 'mcp-client', projectId: 'remote', before: 'unknown', after: 'partial' }],
        )

        const missing = yield* makeKernel([
          watchtowerPlugin({
            home,
            sources: [
              { id: 'gone', name: 'Gone', repo: `file://${root}/nowhere` },
              { id: 'cli', name: 'CLI', help: [{ command: `${root}/no-such-cli` }] },
            ],
          }),
        ])
        const failures = yield* missing.invoke(watchtowerScan, {})
        assert.match(failures.sources[0]?.warnings[0] ?? '', /git clone .* failed .*check the URL and network/)
        assert.match(failures.sources[1]?.warnings[0] ?? '', /gave no help text \(.*\); install .* or remove it from sources\[cli\]\.help/)
      }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
    // About twenty git processes; each takes 10–50 ms on a laptop, more on a loaded CI runner.
    20_000,
  )

  it.live(
    'moves a reference checkout marked refreshLocal to its remote tip before reading it, and leaves a dirty one alone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* temporaryDirectory
        const configFile = `${root}/gitconfig`
        yield* fs.writeFileString(configFile, '')
        const remote = `${root}/remote`
        yield* fs.makeDirectory(remote)
        const inRemote = gitIn({ cwd: remote, configFile })
        const inRoot = gitIn({ cwd: root, configFile })
        const commitRemote = (file: string, content: string, subject: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${remote}/${file}`, content)
            yield* inRemote(['add', '-A'])
            yield* inRemote(['commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', subject])
          })
        yield* inRemote(['init', '--quiet', '-b', 'main'])
        yield* commitRemote('README.md', '# Remote\n', 'chore: initial')
        // Shallow, like the `~/.references` copies (`git clone --depth 50`); `file://` makes git honour the depth.
        yield* inRoot(['clone', '--quiet', '--depth', '1', `file://${remote}`, 'reference'])
        yield* inRoot(['clone', '--quiet', '--depth', '1', `file://${remote}`, 'dirty'])
        yield* fs.writeFileString(`${root}/dirty/scratch.md`, 'work in progress')

        const kernel = yield* makeKernel([
          watchtowerPlugin({
            home: `${root}/home`,
            sources: [
              { id: 'reference', name: 'Reference', localPath: `${root}/reference`, refreshLocal: true },
              { id: 'dirty', name: 'Dirty', localPath: `${root}/dirty`, refreshLocal: true },
            ],
          }),
        ])
        const first = yield* kernel.invoke(watchtowerScan, {})
        assert.deepStrictEqual(
          first.sources.map(source => source.warnings.length),
          [0, 1],
        )

        yield* commitRemote('README.md', '# Remote\n\n## MCP servers\n', 'feat: add MCP servers')
        const second = yield* kernel.invoke(watchtowerScan, {})
        const reference = second.sources.find(source => source.sourceId === 'reference')
        const dirty = second.sources.find(source => source.sourceId === 'dirty')
        assert.deepStrictEqual(reference?.warnings, [])
        assert.deepStrictEqual(
          reference?.commits.map(entry => entry.subject),
          ['feat: add MCP servers'],
          'fetched and moved to the remote tip, then read',
        )
        assert.deepStrictEqual(reference?.featuresAdded, ['mcp-client'])
        assert.deepStrictEqual(dirty?.commits, [], 'a checkout with local changes is read where it stands')
        assert.match(dirty?.warnings[0] ?? '', /has uncommitted changes.*read as it stands/)

        const offline = yield* kernel.invoke(watchtowerScan, { offline: true })
        assert.deepStrictEqual(
          offline.sources.map(source => source.warnings),
          [[], []],
          'an offline scan fetches nothing and warns about nothing',
        )
      }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
    20_000,
  )
})
