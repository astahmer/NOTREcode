import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { Effect, type Scope } from 'effect'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * A row the way Claude Code reports it: `input_tokens` is the uncached part, the cache reads are their own field, so a
 * prompt of 11 856 tokens arrives as 2 in and 11 854 cached. The scripted provider stores what a turn reports, which is
 * what makes this the shape to pin the printed rate against.
 */
const cachedScript = [{ text: ['ok'], usage: { inputTokens: 2, outputTokens: 5, cachedTokens: 11_854 } }]

describe('notre usage', () => {
  live(
    'prints the cache hit rate over the whole prompt: cache reads can never claim more than 100% of it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const file = yield* withScript(dirs, cachedScript)
        const turn = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['-p', 'reply with the word ok', '--yes'],
          env: file,
        })
        assert.isTrue(turn.success, turn.output)
        const usage = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'thread'] })
        assert.isTrue(usage.success, usage.output)
        assert.match(usage.stdout, /\t2 in\t\d+ out\t11854 cached \(100% hit\)/u)
        assert.notInclude(usage.stdout, '592700%')
      }),
    60_000,
  )

  live(
    'reads the four breakdowns the owner asked for, and the project its thread belongs to',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const file = dirs.file('turns.json')
        yield* dirs.writeFile(file, JSON.stringify(cachedScript))
        // A thread created in a project: every call it records carries that project.
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'Charts', '--json'] })
        assert.isTrue(created.success, created.output)
        const thread = (JSON.parse(created.stdout) as { id: string }).id // SAFETY: `--json` prints the operation's `Thread`
        const turn = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          // A thread made by `threads new` has no route until a turn names one (4939968ff), so the turn names it.
          args: ['chat', thread, 'reply with the word ok', '--yes', '--model', 'scripted/default'],
          env: { NOTRECODE_SCRIPTED_MODEL: file },
        })
        assert.isTrue(turn.success, turn.output)

        for (const by of ['provider', 'account', 'model', 'project']) {
          const report = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', by] })
          assert.isTrue(report.success, `${by}: ${report.output}`)
          assert.notInclude(report.stdout, 'no usage recorded yet')
        }
        // The provider and model are the scripted ones; the account is empty (the scripted provider bills directly).
        const byProvider = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'provider'] })
        assert.match(byProvider.stdout, /^scripted\t/mu)
        const byModel = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'model'] })
        assert.match(byModel.stdout, /^default\t/mu)
        // The name that report prints is a name the filter takes.
        const named = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'model', '--model', 'default'] })
        assert.strictEqual(named.stdout, byModel.stdout)
        const byProject = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'project'] })
        assert.include(byProject.stdout, dirs.project)
        // Filtering on a project that recorded nothing answers the empty line, never somebody else's rows.
        const elsewhere = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'provider', '--project', '/nowhere'] })
        assert.isTrue(elsewhere.success, elsewhere.output)
        assert.include(elsewhere.stdout, 'no usage recorded yet')
      }),
    90_000,
  )

  live(
    'prints a header and one column per number, so two calls of different sizes and costs compare by eye',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `usage.record` is the operation a model call records through: two priced calls, of different sizes and costs.
        const calls = [
          { provider: 'openai', model: 'openai/gpt-5', inputTokens: 120_000, outputTokens: 9_000, cachedTokens: 0, costMicros: 12_340_000, measured: true },
          { provider: 'deepseek', model: 'deepseek/deepseek-chat', inputTokens: 1_000, outputTokens: 500, cachedTokens: 0, costMicros: 10_000, measured: true },
        ]
        for (const input of calls) {
          const recorded = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'run', 'usage.record', JSON.stringify(input)] })
          assert.isTrue(recorded.success, recorded.output)
        }

        const report = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'model'] })
        assert.isTrue(report.success, report.output)
        const lines = report.stdout.trimEnd().split('\n')
        assert.lengthOf(lines, 3, `one header and two rows:\n${report.stdout}`)
        // The header spells every column, so a number never arrives without the unit it counts.
        assert.match(lines[0] ?? '', /^model\s+calls\s+in\s+out\s+cached \(hit\)\s+cost$/u)
        // Right-aligned: the same column's numbers end at one index on both rows, whatever their magnitude.
        const endsOf = (pattern: RegExp) =>
          lines.slice(1).map(line => {
            const match = pattern.exec(line)
            return match === null ? -1 : (match.index ?? 0) + (match[1] ?? '').length
          })
        for (const column of [/(\d+) calls/u, /(\d+) in/u, /(\d+) out/u, /\$(\d+\.\d+)/u])
          assert.deepStrictEqual(new Set(endsOf(column)).size, 1, `${column} ends in one column:\n${report.stdout}`)
        // The numbers themselves are the stored ones, unchanged.
        assert.include(report.stdout, '$12.3400')
        assert.include(report.stdout, '$0.0100')
        assert.match(report.stdout, /120000 in/u)

        // `--json` prints the operation's contract, never the table.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['usage', '--by', 'model', '--json'] })
        assert.isTrue(json.success, json.output)
        // SAFETY: `usage --json` prints `usage.report`'s own `UsageReport`, whose groups carry `costMicros`.
        const groups = (JSON.parse(json.stdout) as { groups: ReadonlyArray<{ costMicros: number }> }).groups
        assert.deepStrictEqual(
          groups.map(group => group.costMicros).sort((left, right) => left - right),
          [10_000, 12_340_000],
        )
      }),
    // Two operation writes and two report reads, each booting the core profile.
    60_000,
  )
})
