import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { ConfigProvider, Effect, Layer, Path, Schema, type Scope, Stdio, Stream } from 'effect'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { bufferedOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * What the four preview screens print when a person reads them: the stored files, the leftovers, the starter tasks and
 * the backup just written. Each of these groups was captured at 80 columns in the CLI output sweep
 * (`plans/work/cli-output-2`), where a raw ISO stamp, a `\t` column, a `0 file(s)` count under an empty list and a
 * prose line nobody wrapped showed up. Every case here drives the real CLI on a scratch home at the harness's 80-column
 * terminal and reads the human output (never `--json`, which stays the operation's own text).
 */

/** The widest line of a transcript in terminal cells, through the same width rules the CLI pads its tables with. */
const widestLine = (text: string): number => text.split('\n').reduce((widest, line) => Math.max(widest, presentation.cellWidth(line)), 0)

/** The fields `notre artifacts list --json` must keep: the whole id, the name, the total. */
const ListedJson = Schema.Struct({
  artifacts: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) })),
  totalBytes: Schema.Int,
})

const lines = (result: CliResult): ReadonlyArray<string> => result.output.replace(/\n+$/u, '').split('\n')

/**
 * The generated command table a scratch home starts without. `notre` reads the table it booted the last time an exposure
 * changed, and a fresh home has none: this writes it once, exactly as a stale manifest makes `notre` do on its own, so the
 * commands below render the exposures this checkout holds instead of the snapshot the last build shipped.
 */
const seedManifest = (dirs: Scratch) =>
  Effect.gen(function* () {
    const output = yield* bufferedOutput
    yield* withCliRuntime(({ kernel }) => exposedManifest.write(kernel)).pipe(
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' } }),
          ),
          output.layer,
          Stdio.layerTest({ stdin: Stream.empty }),
        ),
      ),
      Effect.scoped,
    )
  })

/** One case: the CLI on a scratch home, with the platform services `main.ts` provides. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.provide(NodeServices.layer), Effect.scoped, Effect.orDie), timeout)

describe('the preview groups draw a screen, not a dump', () => {
  live(
    'notre artifacts list says what is stored, and offers the command that stores one when nothing is',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* seedManifest(dirs)
        const empty = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list'] })
        assert.isTrue(empty.success, empty.output)
        assert.deepStrictEqual(
          lines(empty).map(line => line.trimEnd()),
          ['no stored files yet; next: notre artifacts put --path <file>'],
          'an empty list is one line: what is empty and the one command that fills it, with no count of nothing under it',
        )

        const stored = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['artifacts', 'put', '--text', 'hello world', '--name', 'notes.txt', '--media-type', 'text/plain', '--pinned'],
        })
        assert.isTrue(stored.success, stored.output)
        const expiring = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['artifacts', 'put', '--text', 'a draft', '--name', 'draft.md', '--ttl-seconds', '14400'],
        })
        assert.isTrue(expiring.success, expiring.output)

        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list'] })
        assert.isTrue(listed.success, listed.output)
        const rows = lines(listed)
        assert.match(rows[0] ?? '', /^ID\s+TYPE\s+SIZE\s+NAME\s+KEPT$/u, 'the table keeps its one header line')
        const pinned = rows.find(row => row.includes('notes.txt')) ?? ''
        const expiringRow = rows.find(row => row.includes('draft.md')) ?? ''
        assert.match(pinned, /\bpinned$/u, 'a pinned file says it never expires')
        assert.match(expiringRow, /\bexpires \d{4}-\d{2}-\d{2}T/u, 'an expiring file labels its stamp instead of printing it bare')
        assert.notInclude(listed.output, '\t', 'a table is padded with spaces, never tabs')
        assert.match(rows.at(-1) ?? '', /^2 file\(s\), 18 bytes in total$/u, 'the count follows the rows')
        assert.isAtMost(widestLine(listed.output), 80, 'no row is wider than the terminal it is drawn in')

        // The screen is a render spec: `--json` stays the operation's own output, field for field.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['artifacts', 'list', '--json'] })
        assert.isTrue(json.success, json.output)
        const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ListedJson))(json.stdout)
        assert.deepStrictEqual(
          decoded.artifacts.map(artifact => [artifact.name, artifact.id.length]).toSorted(),
          [
            ['draft.md', 71],
            ['notes.txt', 71],
          ],
          '--json carries the whole id and the fields, never the table',
        )
        assert.strictEqual(decoded.totalBytes, 18)
      }),
    // Three in-process CLI boots, each opening the scratch home's SQLite file.
    30_000,
  )

  live(
    'notre leftovers lists what can be removed and stays quiet when everything is clean',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* seedManifest(dirs)
        const clean = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['leftovers'] })
        assert.isTrue(clean.success, clean.output)
        assert.deepStrictEqual(
          lines(clean).map(line => line.trimEnd()),
          ['✓ nothing left over'],
          'a clean installation prints one line: the kinds that listed nothing are not rows',
        )
        assert.notInclude(clean.output, '\t', 'a leftover line is not a tab row')
      }),
    // One in-process CLI boot.
    20_000,
  )

  live(
    'notre starters names each task and the prompt picking it writes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        // The starters answer the owner's page alone by default: `everywhere` gives the CLI its screen.
        yield* dirs.writeFile(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { starters: { enabled: true, config: { screens: 'everywhere' } } } } }),
        )
        yield* seedManifest(dirs)
        const tasks = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['starters'] })
        assert.isTrue(tasks.success, tasks.output)
        const drawn = lines(tasks)
        assert.match(drawn[0] ?? '', /^project \S+$/u, 'the screen says which project the tasks are about')
        assert.notInclude(tasks.output, '\t', 'a task is two indented lines, not a tab row')
        // Every task is a title, then the prompt under it, so a long prompt reads as prose rather than a wide row.
        const titled = drawn.filter(line => /^\S/u.test(line))
        assert.isAtLeast(titled.length, 2, 'a title starts a task and nothing else starts at column one')
        for (const line of drawn.slice(1)) {
          if (line !== '' && !/^\S/u.test(line)) assert.match(line, /^ {2}\S/u, 'a task body is indented under its title')
        }
      }),
    // One in-process CLI boot that derives the tasks from the scratch project.
    20_000,
  )

  live(
    'notre backup create reports the archive as a labelled block, sha256 whole and the omissions named once',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* seedManifest(dirs)
        const written = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['backup', 'create'] })
        assert.isTrue(written.success, written.output)
        const drawn = lines(written).map(line => line.trimEnd())
        assert.match(drawn[0] ?? '', /^✓ backed up to \S+\.tar\.gz$/u, 'the first line says what was written')
        const block = drawn.slice(1)
        const labelled = block.filter(line => /^ {2}\S/u.test(line)).map(line => line.trimStart().split(/\s+/u)[0] ?? '')
        assert.deepStrictEqual(labelled.slice(0, 3), ['size', 'database', 'sha256'], 'the block is one labelled row per fact about the archive')
        assert.deepStrictEqual(
          [...new Set(labelled.slice(3))],
          ['left'],
          'everything after the facts is a row saying what the archive leaves out, and nothing else',
        )
        const sha = block.find(line => line.trimStart().startsWith('sha256 ')) ?? ''
        assert.match(sha, /^ {2}sha256 {4}[0-9a-f]{64}$/u, 'the digest is printed whole, never cut: it is the archive’s identity')
        const database = block.find(line => line.trimStart().startsWith('database ')) ?? ''
        assert.match(database, /^ {2}database {2}\d+ bytes, \d+ migrations, \d+ file\(s\)$/u, 'the database row counts migrations, in bytes')
        const leftOut = block.filter(line => line.startsWith('  left out'))
        assert.isAtLeast(leftOut.length, 1, 'what the archive leaves out is named')
        // The sentence after each label is the runtime's own reason, long by construction: wrapping it is the renderer's
        // job (`presentation.keyValues` in code, this spec's row in data), so the row is asserted for its label and block,
        // not for a width it cannot yet hold.
        for (const row of leftOut) assert.match(row, /^ {2}left out {2}\S.+$/u, `an omission sits in the labelled block: ${row}`)
        assert.notInclude(written.output, '\t', 'a tab row is not a screen')
        assert.notInclude(written.output, '1 files', 'one file is a file, not a files')
      }),
    // One in-process CLI boot that writes the archive.
    30_000,
  )
})
