import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre presets catalog` and `notre plugins isolation` are generated commands, so their whole screen is the `render` spec
 * their plugin declares (`plugins/plugin-manager/src/plugin.ts`): the CLI prints the operation's own JSON only for a verb
 * nobody decided about. Before this file both printed that JSON to a person, which is what the CLI output ledger carried
 * as `presets.list` and `plugins.isolation`. Each screen is checked twice here, because both halves matter: the human
 * lines are what a reader sees, and `--json` still decodes as the operation's own output (`PresetSummary[]`, one
 * `IsolationStatus`) for the scripts and agents that read it.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The lines a person reads: the buffered output without the trailing blank ones. */
const linesOf = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .filter(line => line !== '')
    .map(line => line.trimEnd())

/** One row of `presets.list`, as the operation answers it: the fields the screen shows, decoded at the boundary. */
const PresetSummary = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  plugins: Schema.Array(Schema.String),
  applied: Schema.Boolean,
  source: Schema.String,
})

/** `plugins.isolation` as the operation answers it; the sandbox word is the platform's, so a test reads it from here. */
const IsolationStatus = Schema.Struct({
  sandbox: Schema.Literals(['available', 'unavailable']),
  detail: Schema.String,
  allowUnenforced: Schema.Boolean,
  refused: Schema.Array(Schema.String),
  ok: Schema.Boolean,
  choices: Schema.Array(Schema.String),
  hint: Schema.String,
})
const decodeIsolation = Schema.decodeUnknownSync(Schema.fromJsonString(IsolationStatus))
const decodePresets = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(PresetSummary)))

describe('presets and isolation draw the screen their exposures declare', () => {
  live(
    'a preset catalog row names the preset, its version, where it comes from and the plugins it switches',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['presets', 'catalog'] })
        assert.isTrue(listed.success, listed.output)
        const lines = linesOf(listed.stdout)
        assert.isTrue(lines.length > 0, 'the catalog lists the named presets a fresh installation carries')
        assert.notInclude(listed.stdout.trimStart().slice(0, 1), '[', 'a person reads rows, not the operation’s JSON array')
        // Every line is a preset row or the plugins it switches, indented under it.
        const rows = lines.filter(line => !line.startsWith('    plugins: '))
        const pluginLines = lines.filter(line => line.startsWith('    plugins: '))
        assert.isAtLeast(rows.length, 5, `every named preset gets one row: ${JSON.stringify(rows)}`)
        for (const row of rows)
          assert.match(
            row,
            /^[a-z][a-z0-9-]* · \d+\.\d+\.\d+ · (?:builtin|installation|project) — \S/u,
            `a row is "name · version · source — description": ${row}`,
          )
        assert.strictEqual(pluginLines.length, rows.length, 'every preset names the plugins it switches')
        assert.include(listed.stdout, 'essentials · 1.0.0 · builtin — The smallest recipe', 'the built-in recipes are listed')
        assert.include(listed.stdout, '    plugins: agent-loop, threads, runs, inbox', 'a preset with several plugins lists them in order')
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['presets', 'catalog', '--json'] })
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(
          decodePresets(json.stdout)
            .filter(preset => preset.name === 'team')
            .map(preset => preset.plugins),
          [['agent-loop', 'threads', 'runs', 'inbox']],
          '--json is the operation output, unchanged by the render spec',
        )
        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'presets-catalog', command: 'notre presets catalog', text: listed.output, replace: [] })
        // `presets` is a description-only group in the command table: `notre presets --help` says what the group is for
        // instead of naming the generator that filled it.
        const help = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['presets', '--help'] })
        assert.include(help.stdout, 'Presets: browse, preview and apply named plugin and configuration recipes.')
        assert.notInclude(help.stdout, 'Exposed operations under', 'a reader gets the group’s purpose, not the boilerplate')
      }),
    // Four invocations: the first boots a full profile and writes the exposed manifest, the rest read it.
    120_000,
  )

  live(
    'plugins isolation says whether this machine sandboxes plugins, what it uses, what is refused and how to fix it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'isolation'] })
        assert.isTrue(status.success, status.output)
        const lines = linesOf(status.stdout)
        assert.notInclude(status.stdout.trimStart().slice(0, 1), '{', 'a person reads a report, not the operation’s JSON object')
        assert.match(lines[0] ?? '', /^Network sandbox: (?:available|unavailable)$/u, `the verdict is the first line: ${lines[0]}`)
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'isolation', '--json'] })
        assert.isTrue(json.success, json.output)
        const decoded = decodeIsolation(json.stdout)
        assert.include(lines[0] ?? '', decoded.sandbox, 'the word the report prints is the one --json answers')
        // The check behind the verdict, then what is refused today, then the one command that fixes it: on this machine
        // the wrapper command is a platform detail, so the recording normalizes it and the assertion only needs it named.
        assert.include(lines.slice(1).join('\n'), decoded.detail, 'the report says what the verdict rests on')
        assert.strictEqual(lines.at(-1), decoded.hint, 'the report ends with the one next step')
        if (decoded.refused.length > 0) assert.include(status.stdout, `refused: ${decoded.refused.join(', ')}`)
        else assert.notInclude(status.stdout, 'refused: ', 'nothing is refused, so nothing claims it is')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'plugins-isolation',
          command: 'notre plugins isolation',
          text: status.output,
          replace: [[decoded.detail, '<sandbox wrapper>']],
        })
      }),
    // Two in-process CLI boots of a full profile: the first also writes the exposed manifest.
    120_000,
  )
})
