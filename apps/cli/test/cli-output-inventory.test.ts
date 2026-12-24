import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CommandSpec } from 'effect/cli'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, type Scope, Stdio, Stream } from 'effect'
import { cliTree } from '../src/cli.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { bufferedOutput } from '../src/output.ts'
import { withCliRuntime } from '../src/runtime.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import {
  categoryOf,
  coverageOf,
  declaredOperations,
  handWrittenRaw,
  pendingCeiling,
  pendingReports,
  rawByDesign,
  type OutputCategory,
  type VerbRow,
} from './cli-output-policy-fixtures.ts'

/**
 * The output inventory: every `notre` verb the CLI generates from an exposed operation has to say what a person sees — a
 * `render` spec, a row in `rawByDesign` (the JSON is the deliverable) or a row in `pendingReports` (a report still
 * missing, under a ceiling that only goes down). The manifest is the one a default profile boots, so a verb added by a
 * plugin that forgets to declare either lands here as a failure naming its operation id, instead of quietly printing
 * JSON as the only human screen (AGENTS.md golden rule 9: a claim no test proves is not proved).
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** One sentence a reader can check: the test refuses a stub instead of letting a ledger fill with "todo". */
const assertBounded = (what: string, text: string) => {
  assert.isAtLeast(text.trim().length, 40, `${what} says what the screen is, not just that there is none: "${text}"`)
  assert.notMatch(text, /(?:\bfixme\b|\btbd\b|\btodo\b|\bn\/a\b)/iu, `${what} names the shape or the missing screen`)
}

/** Every command path the hand-written tree parses, groups included, root excluded. */
const handWrittenLeaves = () => {
  const tree = cliTree.handWritten()
  const walk = (path: ReadonlyArray<string>): ReadonlyArray<string> => {
    const spec = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', ...path]))
    if (spec === undefined) return []
    const here = path.length > 0 && spec.subcommands.length === 0 ? [path.join(' ')] : []
    return [...here, ...spec.subcommands.flatMap(sub => walk([...path, sub.name]))]
  }
  return walk([])
}

/**
 * Built-ins a fresh installation leaves off: membership and invitations are multiplayer, WebMCP waits for the person's
 * own switch. The generated inventory covers every command a boot can expose, so this scratch home turns them on the way
 * a person would.
 */
const shippedOff = ['members', 'invites', 'webmcp']

const enableShippedOff = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      `${JSON.stringify({ plugins: { builtin: Object.fromEntries(shippedOff.map(id => [id, { enabled: true }])) } }, null, 2)}\n`,
    )
  })

describe('the CLI output inventory', () => {
  live(
    'every generated verb declares what a person sees',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const environment = ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, NOTRECODE_SHARED_SERVER: 'off' },
          }),
        )
        yield* enableShippedOff(dirs.home)
        const output = yield* bufferedOutput
        // `notre --help` reads the cached manifest and never boots, so a fresh home has no `render` specs to read: boot the
        // runtime as `notre` does when the manifest is stale, then read back the manifest it wrote.
        yield* withCliRuntime(({ kernel }) => exposedManifest.write(kernel)).pipe(
          Effect.provide(Layer.mergeAll(environment, output.layer, Stdio.layerTest({ stdin: Stream.empty }))),
          Effect.scoped,
        )
        const operations = yield* exposedManifest.load({ mode: 'cached', boot: () => Effect.succeed([]) }).pipe(Effect.provide(environment))
        const commands = exposedPlan.commands({ operations })
        assert.isAbove(commands.length, 100, 'the boot exposes the generated half of the command tree')

        const rows: ReadonlyArray<VerbRow> = commands.map(command => ({
          path: command.path.join(' '),
          operation: command.exposed.operation,
          category: categoryOf(command.exposed.operation, command.exposed.kind),
          render: command.exposed.render?._tag,
        }))
        const coverage = coverageOf(rows)
        assert.deepStrictEqual(
          coverage.uncovered.map(row => `${row.operation} (\`notre ${row.path}\`, ${row.category})`),
          [],
          'each of these verbs prints the operation’s own JSON with nothing declaring whether that is the answer',
        )

        // The two halves of the loop, in both directions: a declaration about a verb that no longer exists is stale, and so
        // is one about a verb that now has a formatter (the ledger is the gap, so landing the fix deletes the row).
        const byOperation = new Map(rows.map(row => [row.operation, row]))
        const stale = declaredOperations.filter(id => byOperation.get(id) === undefined)
        assert.deepStrictEqual(stale, [], 'these operations are no longer generated commands: drop their rows')
        const rendered = declaredOperations.filter(id => byOperation.get(id)?.render !== undefined)
        assert.deepStrictEqual(rendered, [], 'these verbs now have a render spec: drop their rows and lower the ceiling')
        assert.deepStrictEqual(
          [...rawByDesign.keys()].filter(id => pendingReports.has(id)),
          [],
          'a verb is either the answer or a missing report, never both',
        )

        for (const [id, row] of rawByDesign) assertBounded(`rawByDesign["${id}"].why`, row.why)
        for (const [id, row] of pendingReports) assertBounded(`pendingReports["${id}"].shows`, row.shows)

        assert.isAtMost(
          coverage.pending.length,
          pendingCeiling,
          'the pending ledger only shrinks: write the report, then lower pendingCeiling in the same change',
        )
        const categories = new Set<OutputCategory>(['list', 'show', 'read', 'write'])
        for (const row of rows) assert.isTrue(categories.has(row.category), `${row.operation} has a category`)
        // The labels are derived, so a list is never filed as a single thing: `*.list` reads as a list, `*.get` as a show.
        assert.strictEqual(categoryOf('threads.list', 'query'), 'list')
        assert.strictEqual(categoryOf('threads.get', 'query'), 'show')
        assert.strictEqual(categoryOf('threads.rename', 'mutation'), 'write')
        // The two rows this change closed (`plugins/members/src/exposures.ts`) are owned by a formatter, not the ledger.
        for (const id of ['members.uninvite', 'orgs.roles.remove']) {
          assert.isTrue(
            coverage.owned.some(row => row.operation === id),
            `${id} declares a render spec, so a person sees what was revoked or removed`,
          )
        }
      }),
    // One full runtime boot for the cached manifest, then the plan over ~350 operations.
    60_000,
  )

  live(
    'each hand-written command that prints a payload says why, and cites a recording that exists',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const leaves = new Set(handWrittenLeaves())
        const stale = [...handWrittenRaw.keys()].filter(commandPath => !leaves.has(commandPath))
        assert.deepStrictEqual(stale, [], 'these paths are no longer hand-written leaf commands: drop their rows')
        const artifacts = path.resolve(import.meta.dirname, '..')
        for (const [commandPath, row] of handWrittenRaw) {
          assertBounded(`handWrittenRaw["${commandPath}"].why`, row.why)
          assert.isTrue(
            yield* fs.exists(path.join(artifacts, row.evidence)),
            `notre ${commandPath} cites ${row.evidence}, which is not recorded: record it with NOTRECODE_SCREENSHOTS=1`,
          )
        }
        // The escape hatch stays an escape hatch: `--json` on `ops run` is the named operation's own output, not a report.
        const dirs = yield* scratch
        const ran = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['ops', 'run', 'threads.create', '{"title":"inventory raw"}', '--json'],
        })
        assert.isTrue(ran.success, ran.output)
        assert.include(ran.stdout, '"title": "inventory raw"', 'ops run prints the operation output unchanged')
        // A formatter-owned verb draws its declared screen: the empty state is the one thing it prints with nothing to list.
        yield* enableShippedOff(dirs.home)
        const empty = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['orgs', 'list'] })
        assert.include(empty.stdout, 'no organizations', 'notre orgs list draws its declared empty state')
        assert.notInclude(empty.stdout, '"orgs"', 'and does not fall back to the operation JSON')
      }),
    // One in-process CLI boot for `ops run`, a second for `orgs list`.
    30_000,
  )

  it('a newly generated verb with no decision is the one thing the gate refuses', () => {
    const fresh: VerbRow = { path: 'invented list', operation: 'invented.list', category: 'list', render: undefined }
    const coverage = coverageOf([fresh])
    assert.deepStrictEqual(
      coverage.uncovered.map(row => row.operation),
      ['invented.list'],
      'a verb nobody decided about is uncovered, and the failure names its operation id',
    )
    // Declared either way, the same verb is covered: a raw row when the JSON is the answer, the pending ledger otherwise.
    const pending: VerbRow = { path: 'triggers show', operation: 'triggers.get', category: 'show', render: undefined }
    const raw: VerbRow = { path: 'threads export', operation: 'threads.export', category: 'show', render: undefined }
    assert.deepStrictEqual(coverageOf([pending]).uncovered, [])
    assert.deepStrictEqual(coverageOf([raw]).uncovered, [])
    assert.deepStrictEqual(
      coverageOf([pending]).pending.map(row => row.operation),
      ['triggers.get'],
    )
    assert.deepStrictEqual(
      coverageOf([raw]).raw.map(row => row.operation),
      ['threads.export'],
    )
    // A verb that declares a formatter needs no ledger row: the formatter is the decision.
    assert.deepStrictEqual(
      coverageOf([{ ...pending, render: 'Text' }]).owned.map(row => row.operation),
      ['triggers.get'],
    )
  })
})
