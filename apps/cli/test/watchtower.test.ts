import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

/** One watched project: a plain directory (no git, no CLI), read offline, so the scan spawns nothing. */
const watchedFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  const fixture = path.join(dirs.root, 'fixture')
  yield* fs.makeDirectory(path.join(fixture, 'packages', 'mcp-client'), { recursive: true })
  yield* fs.writeFileString(path.join(fixture, 'README.md'), '# Fixture\n\n## MCP servers\n\n## Terminal UI\n')
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify({
      plugins: {
        builtin: {
          watchtower: {
            config: {
              sources: [{ id: 'fixture', name: 'Fixture', localPath: fixture }],
              oursRoot: dirs.project,
              weekly: { intervalDays: 1 },
            },
          },
        },
      },
    }),
  )

  return { dirs, fixture }
})

describe.concurrent('watchtower', () => {
  live(
    'scan --offline records a snapshot, report renders the comparison (and --write writes it), diff compares against it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { dirs, fixture } = yield* watchedFixture
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const scanned = yield* run(['watchtower', 'scan', '--offline', '--json'])
        assert.isTrue(scanned.success, scanned.output)
        const scan = parse<{ scanId: string; sources: ReadonlyArray<{ sourceId: string; head: string | null; signalCount: number }> }>(scanned.stdout)
        assert.deepStrictEqual(
          scan.sources.map(source => [source.sourceId, source.head]),
          [['fixture', null]],
        )
        assert.isAbove(scan.sources[0]?.signalCount ?? 0, 0)

        const human = yield* run(['watchtower', 'scan', '--offline', '--source', 'fixture'])
        assert.isTrue(human.success, human.output)
        assert.match(human.stdout, /^fixture\tno git head\t0 new commit\(s\)\t\+\d+\/-\d+ features\t\d+ signals$/mu)
        const scanId = /^scan (\S+)$/mu.exec(human.stdout)?.[1] ?? '<none>'
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'watchtower-scan',
          command: 'notre watchtower scan --offline --source fixture',
          text: human.output,
          replace: [
            [fixture, '<fixture>'],
            [scanId, '<scan>'],
          ],
        })

        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['watchtower', 'scan', '--offline', '--source', 'nope', '--json'] })
        assert.strictEqual(unknown.exitCode, 1)
        assert.include(unknown.stderr, 'nope')

        const target = path.join(dirs.root, 'COMPARISON.md')
        const reported = yield* run(['watchtower', 'report', '--write', target, '--json'])
        assert.isTrue(reported.success, reported.output)
        const report = parse<{ reportId: string; markdown: string; written: string | null }>(reported.stdout)
        assert.strictEqual(report.written, target)
        assert.include(report.markdown, 'Fixture')
        assert.strictEqual(yield* fs.readFileString(target), report.markdown)

        const markdown = yield* run(['watchtower', 'report'])
        assert.include(markdown.stdout, 'Fixture')
        assert.include(markdown.stderr, '`notre watchtower diff`')

        const diffed = yield* run(['watchtower', 'diff', '--json'])
        assert.isTrue(diffed.success, diffed.output)
        const diff = parse<{ sinceReportId: string | null; sources: ReadonlyArray<{ sourceId: string; commits: ReadonlyArray<unknown> }> }>(diffed.stdout)
        assert.isString(diff.sinceReportId)
        assert.notStrictEqual(diff.sinceReportId, null)
        assert.include((yield* run(['watchtower', 'diff'])).stdout, `since report ${diff.sinceReportId}`)

        // The weekly run kind is registered beside the operations, from the same `watchtower` built-in entry (full profile).
        assert.include((yield* run(['ops', 'run', 'runs.kinds'])).stdout, 'watchtower.weekly')
      }),
    30_000,
  )

  live(
    'an online scan fetches docsUrls with the client the built-in entry brings (the CLI entry provides none)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // Port 9 (discard) refuses at once: the fetch is attempted and fails, without a network or a server.
        const url = 'http://127.0.0.1:9/changelog'
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: { builtin: { watchtower: { config: { sources: [{ id: 'docs', name: 'Docs', docsUrls: [url] }], oursRoot: dirs.project } } } },
          }),
        )
        const scanned = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['watchtower', 'scan', '--source', 'docs', '--json'] })
        assert.isTrue(scanned.success, scanned.output)
        const warnings = parse<{ sources: ReadonlyArray<{ warnings: ReadonlyArray<string> }> }>(scanned.stdout).sources.flatMap(source => source.warnings)
        assert.deepStrictEqual(warnings, [`${url} could not be fetched; check the URL or the network`])
      }),
    // Boots the full CLI profile (every built-in) for one scan.
    15_000,
  )

  live(
    'diff before any report says everything counts as new',
    () =>
      Effect.gen(function* () {
        const { dirs } = yield* watchedFixture
        const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['watchtower', 'diff'] })
        assert.isTrue(result.success, result.output)
        assert.include(result.stdout, 'no report recorded yet')
      }),
    // Boots the full CLI profile (every built-in) for one diff.
    15_000,
  )
})
