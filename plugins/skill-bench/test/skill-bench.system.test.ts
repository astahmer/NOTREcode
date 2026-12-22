import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { evalsBuiltin, type EvalsOptions } from '@notrecode/evals/builtin'
import { evalsPlugin } from '@notrecode/evals'
import type { EvalTask } from '@notrecode/evals/contracts'
import { Host } from '@notrecode/host'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { builtin, distributionBuiltins, local, type Runtime } from '@notrecode/runtime'
import { skillBenchPlugin } from '@notrecode/skill-bench'
import { skillBenchBuiltin } from '@notrecode/skill-bench/builtin'
import {
  skillbenchDraft,
  skillbenchEstimate,
  skillbenchLeaderboard,
  skillbenchLint,
  skillbenchLive,
  skillbenchMatch,
  skillbenchMatches,
  skillbenchRun,
} from '@notrecode/skill-bench/contracts'
import { ConfigProvider, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** The repository's own `notre`, so each eval run starts the code under test rather than an installed release. */
const notre = new URL('../../../apps/cli/src/main.ts', import.meta.url).pathname

/** A home for the installation, the directory runs make their scratch homes in, and one for skill folders. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skill-bench-test-' })
  const runs = path.join(root, 'runs')
  yield* fs.makeDirectory(runs, { recursive: true })
  const skill = (version: string, files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const dir = path.join(root, 'skills', version, 'demo')
      yield* fs.makeDirectory(dir, { recursive: true })
      yield* Effect.forEach(Object.entries(files), ([file, text]) => fs.writeFileString(path.join(dir, file), text), { discard: true })

      return dir
    })

  const project = path.join(root, 'project')
  // A project with settings of its own is one trust has to grant; an empty one is trusted as having nothing to load.
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(path.join(project, '.notrecode', 'config.json'), '{}\n')

  return { home: path.join(root, 'home'), project, runs, left: fs.readDirectory(runs), skill }
})

/** One process on `home` with evals and the skill bench on, a priced scripted model answering every model call `turns`. */
const session = <A, E>(
  options: {
    readonly home: string
    readonly evals: EvalsOptions
    readonly turns: ReadonlyArray<{ readonly text: ReadonlyArray<string> }>
    readonly project?: string
  },
  use: Effect.Effect<A, E, Kernel | Runtime>,
) =>
  Effect.gen(function* () {
    const host = yield* Host
    const evals: EvalsOptions = { cli: { command: host.execPath, args: ['--no-warnings', notre] }, ...options.evals }
    const models = builtin({
      id: 'models',
      description: 'Models with a priced scripted provider.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        modelsPlugin(),
        scriptedModels({ turns: options.turns, repeat: true, price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } }),
      ],
    })
    const entries = [
      ...builtinPlugins.filter(entry => !['evals', 'models', 'skill-bench'].includes(entry.id)),
      models,
      builtin({ ...evalsBuiltin, enabledByDefault: true, load: async () => [evalsPlugin(evals)] }),
      builtin({ ...skillBenchBuiltin, enabledByDefault: true, load: async () => [skillBenchPlugin()] }),
    ]
    const runtime = local({ project: options.project ?? null, pluginLoad: 'off', builtins: () => withConfigBuiltin(entries), plugins: [] })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

const skillV1 = {
  'SKILL.md':
    '---\nname: demo\ndescription: Use when the user asks for a release note; writes NOTES.md in the house style.\n---\nWrite NOTES.md with a one-line summary.\n',
}
const skillV2 = {
  'SKILL.md':
    '---\nname: demo\ndescription: Use when the user asks for a release note; writes NOTES.md with a summary and a list of changes.\n---\nWrite NOTES.md: a summary line, then one bullet per change.\n',
}

/** Work the skill should improve: graded by a judge rubric, its transcript writes NOTES.md. */
const notes: EvalTask = {
  id: 'demo-notes',
  title: 'Writes a release note',
  prompt: 'Write the release note for 1.2.',
  skill: 'demo',
  files: {},
  scorers: [{ type: 'judge', rubric: 'NOTES.md has a summary line.' }],
  threshold: 0.5,
  tokenGuess: { input: 1000, output: 100 },
  script: [{ toolCalls: [{ id: 'c1', name: 'shell_run', params: { command: 'echo "1.2: faster" > NOTES.md' } }] }, { text: ['Written.'] }],
}

/** A trigger case: the request should load the skill; graded only by whether it did, so never judged pairwise. */
const loads: EvalTask = {
  id: 'demo-loads',
  title: 'Loads demo for a release note',
  prompt: 'Draft the release note.',
  skill: 'demo',
  files: {},
  scorers: [{ type: 'skill-loaded', name: 'demo' }],
  tokenGuess: { input: 1000, output: 100 },
  script: [{ toolCalls: [{ id: 'c1', name: 'skills_get', params: { name: 'demo' } }] }, { text: ['Done.'] }],
}

/** The scripted judge: a rubric score for evals, and a pairwise pick that always names the first answer shown. */
const judgeTurns = [{ text: ['{"score": 0.7, "winner": "1", "reason": "the first one reads better"}'] }]
const judge = { model: 'scripted/default', budgetMicros: 1_000_000 }

// Each run starts `notre` about three times on its own scratch home (about 3 s each); a match here is four runs, and
// the evals system test measured up to 3x slower on CI: 480 s keeps a slow box green and still fails a hang.
const timeout = 480_000

describe('skill bench', () => {
  it.live(
    'plays a dry match of a skill folder against no skill and two versions against each other, judges each pair in both orders, and ranks them',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const v1 = yield* dirs.skill('v1', skillV1)
        const v2 = yield* dirs.skill('v2', skillV2)
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [notes, loads] }, turns: judgeTurns },
          Effect.gen(function* () {
            const kernel = yield* Kernel

            const linted = yield* kernel.invoke(skillbenchLint, { dir: v1 })
            assert.strictEqual(linted.name, 'demo')
            assert.isAbove(linted.score, 50)
            assert.deepStrictEqual(
              linted.findings.filter(finding => finding.severity === 'error'),
              [],
            )

            const same = yield* kernel.invoke(skillbenchEstimate, { a: { dir: v1 }, b: { dir: v1 }, budgetMicros: 1 }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(same), 'a skill never plays itself')

            const plan = { a: { dir: v1 }, b: 'none' as const, repeats: 1, dry: true, budgetMicros: 1, judge }
            const shown = yield* kernel.invoke(skillbenchEstimate, plan)
            assert.deepStrictEqual([shown.tasks, shown.runs, shown.refusals], [['demo-notes', 'demo-loads'], 4, []])
            assert.isAbove(shown.pairwiseMicros, 0, 'the work task is judged pairwise: two calls, priced')
            const tooLow = yield* kernel.invoke(skillbenchRun, { ...plan, acceptTotalMicros: shown.totalMicros - 1 }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(tooLow), 'a match above the accepted total never starts')

            // The live board, followed while the match plays: what the arena draws.
            const watched = yield* kernel.stream(skillbenchLive, {}).pipe(
              Stream.takeUntil(live => live?.phase === 'done' || live?.phase === 'failed'),
              Stream.runCollect,
              Effect.forkChild,
            )
            // The same match from a second runtime on this home, as the arena of a running server follows one a shell plays.
            const following = yield* Deferred.make<void>()
            const elsewhere = yield* session(
              { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [notes, loads] }, turns: judgeTurns },
              Effect.gen(function* () {
                const server = yield* Kernel
                return yield* server.stream(skillbenchLive, {}).pipe(
                  Stream.tap(() => Deferred.succeed(following, undefined)),
                  Stream.takeUntil(live => live?.phase === 'done' || live?.phase === 'failed'),
                  Stream.runCollect,
                )
              }),
            ).pipe(Effect.forkChild)
            yield* Deferred.await(following)
            const lift = yield* kernel.invoke(skillbenchRun, { ...plan, acceptTotalMicros: shown.totalMicros })
            const seen = [...(yield* Fiber.join(watched))]
            const last = seen.at(-1)
            const reached = yield* Fiber.join(elsewhere).pipe(Effect.timeoutOption('20 seconds'))
            assert.deepStrictEqual(
              Option.map(reached, boards => [...boards].at(-1)),
              Option.some(last),
              'a match played by one process ends on the board of every other',
            )
            assert.deepStrictEqual(
              [...new Set(seen.flatMap(live => (live === null ? [] : [live.phase])))],
              ['playing', 'judging', 'done'],
              'the board plays the runs, then judges, then ends',
            )
            assert.isTrue(
              seen.some(live => live?.phase === 'playing' && live.runs.running.length === 1),
              'the board shows the run in play',
            )
            assert.deepStrictEqual(last?.runs.done.map(run => run.player).toSorted(), [0, 0, 1, 1], 'every graded run lands on its side')
            assert.deepStrictEqual([last?.pairs.total, last?.pairs.done.map(pair => pair.winner), last?.matchId, last?.winner], [1, ['tie'], lift.id, null])
            assert.match(lift.a.player, /^demo@[0-9a-f]{8}$/)
            assert.strictEqual(lift.b.player, 'none')
            assert.deepStrictEqual([lift.a.source, lift.b.source], [v1, undefined], 'a side keeps what it was played from, for a rematch')
            assert.deepStrictEqual([lift.a.runs, lift.b.runs, lift.a.loaded, lift.b.loaded], [2, 2, 1, 0], 'only the side with the skill loads it')
            assert.deepStrictEqual(lift.triggers.a, { recall: 1, specificity: null, cases: 1 })
            assert.deepStrictEqual(lift.triggers.b, { recall: null, specificity: null, cases: 1 })
            assert.strictEqual(lift.pairs.length, 1, 'the trigger case is not judged pairwise')
            const pair = lift.pairs[0]
            assert.strictEqual(pair?.task, 'demo-notes')
            assert.strictEqual(pair?.winner, 'tie', 'a judge that always picks the first answer picks by position: a tie')
            assert.notStrictEqual(pair?.firstOrder, pair?.secondOrder)
            assert.strictEqual(lift.verdict, 'unclear', 'one pair decides nothing')
            assert.include(lift.summary, 'under three pairs')
            assert.isAbove(lift.judgeCostMicros, 0)
            assert.deepStrictEqual(yield* dirs.left, [], 'every scratch home is removed after its run')

            const versus = yield* kernel.invoke(skillbenchRun, {
              ...plan,
              b: { dir: v2 },
              acceptTotalMicros: (yield* kernel.invoke(skillbenchEstimate, { ...plan, b: { dir: v2 } })).totalMicros,
            })
            assert.notStrictEqual(versus.a.player, versus.b.player)
            assert.deepStrictEqual([versus.a.loaded, versus.b.loaded], [1, 1], 'both versions sit in one seat and both load')

            const listed = yield* kernel.invoke(skillbenchMatches, {})
            assert.deepStrictEqual(
              listed.map(row => row.id),
              [versus.id, lift.id],
              'newest first',
            )
            assert.deepStrictEqual(yield* kernel.invoke(skillbenchMatch, { id: lift.id }), lift, 'a match reads back whole')
            assert.deepStrictEqual(yield* kernel.invoke(skillbenchMatch, {}), versus, 'no id reads the latest')

            assert.deepStrictEqual(yield* kernel.invoke(skillbenchLeaderboard, {}), [], 'dry matches stay off the board unless asked')
            const board = yield* kernel.invoke(skillbenchLeaderboard, { includeDry: true })
            assert.sameMembers(
              board.map(row => row.player),
              [lift.a.player, 'none', versus.b.player],
            )
            assert.strictEqual(board.find(row => row.player === lift.a.player)?.matches, 2)
            assert.deepStrictEqual(
              [lift.a.player, versus.b.player, 'none'].map(player => board.find(row => row.player === player)?.version),
              [1, 2, undefined],
              'a skill’s versions are numbered by the first match each played',
            )
            const first = board.find(row => row.player === lift.a.player)
            assert.deepStrictEqual(
              first?.recent?.map(entry => [entry.match, entry.result]),
              [
                [versus.id, 'open'],
                [lift.id, 'open'],
              ],
              'newest first; a dry match settles nothing',
            )
            assert.closeTo(
              (first?.recent ?? []).reduce((total, entry) => total + entry.change, 0),
              (first?.rating ?? 0) - 1_000,
              1e-9,
              'its matches’ changes add up to its rating',
            )
            assert.deepStrictEqual([listed[0]?.scoreDeltaLow, listed[0]?.scoreDeltaHigh], [versus.scoreDeltaLow, versus.scoreDeltaHigh])
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'plays three skills on the same tasks in one contest: each once, every two judged, ranked, and each duel kept as a match',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const v1 = yield* dirs.skill('v1', skillV1)
        const v2 = yield* dirs.skill('v2', skillV2)
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [notes] }, turns: judgeTurns },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = { a: { dir: v1 }, b: { dir: v2 }, more: ['none' as const], repeats: 1, dry: true, budgetMicros: 1, judge }
            const twice = yield* kernel.invoke(skillbenchEstimate, { ...plan, more: [{ dir: v1 }] }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(twice), 'no skill plays a contest twice')

            const shown = yield* kernel.invoke(skillbenchEstimate, plan)
            assert.deepStrictEqual([shown.runs, shown.duels, shown.comparisons, shown.refusals], [3, 3, 6, []], 'three runs, not one pair of runs per duel')

            const top = yield* kernel.invoke(skillbenchRun, { ...plan, acceptTotalMicros: shown.totalMicros })
            const contest = top.contest
            assert.isDefined(contest)
            assert.strictEqual(contest.ranking.length, 3)
            assert.deepStrictEqual(
              contest.ranking.map(each => each.runs),
              [1, 1, 1],
              'each skill ran once, whatever its number of duels',
            )
            assert.isNull(contest.winner, 'one pair a duel decides nothing')
            const listed = yield* kernel.invoke(skillbenchMatches, {})
            assert.sameMembers(
              listed.map(row => row.id),
              contest.duels.map(duel => duel.id),
            )
            assert.deepStrictEqual(
              listed.map(row => row.contest),
              contest.duels.map(() => ({ id: contest.id, players: 3 })),
            )
            for (const duel of contest.duels) assert.deepStrictEqual((yield* kernel.invoke(skillbenchMatch, { id: duel.id }))?.contest, contest)
            assert.deepStrictEqual(yield* kernel.invoke(skillbenchMatch, {}), top, 'the duel of the top two is the latest match')

            const live = yield* kernel.stream(skillbenchLive, {}).pipe(Stream.runHead)
            const seen = live._tag === 'Some' ? live.value : null
            assert.deepStrictEqual([seen?.players.length, seen?.runs.done.length, seen?.pairs.done.length, seen?.matchId], [3, 3, 3, top.id])
            assert.deepStrictEqual(yield* dirs.left, [], 'every scratch home is removed after its run')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'judges a pair with a council by majority, and plays one match on several agents with a verdict and a board for each',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const v1 = yield* dirs.skill('v1', skillV1)
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [notes, loads] }, turns: judgeTurns },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = { a: { dir: v1 }, b: 'none' as const, repeats: 1, dry: true, budgetMicros: 1, judge }
            const shown = yield* kernel.invoke(skillbenchEstimate, plan)

            const both = yield* kernel.invoke(skillbenchEstimate, { ...plan, judges: [judge] }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(both), 'one judge or a council, never both')
            const { judge: _one, ...unjudged } = plan
            const council = { ...unjudged, judges: [judge, judge, judge] }
            const councilShown = yield* kernel.invoke(skillbenchEstimate, council)
            assert.strictEqual(councilShown.pairwiseMicros, shown.pairwiseMicros * 3, 'each judge compares every pair')
            const voted = yield* kernel.invoke(skillbenchRun, { ...council, acceptTotalMicros: councilShown.totalMicros })
            const ballot = voted.pairs[0]
            assert.deepStrictEqual(
              ballot?.votes?.map(vote => vote.pick),
              ['tie', 'tie', 'tie'],
              'every judge picks by position, so each calls a tie',
            )
            assert.strictEqual(ballot?.winner, 'tie')
            assert.match(ballot?.reason ?? '', /^3 of 3 judges called a tie/)
            assert.strictEqual(voted.judges?.length, 3, 'the match keeps its council, to be played again')

            const lineup = { ...plan, agents: [{}, { model: 'scripted/default' }] }
            const twice = yield* kernel.invoke(skillbenchEstimate, { ...plan, agents: [{}, {}] }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(twice), 'an agent is in the lineup once')
            const mixed = yield* kernel.invoke(skillbenchEstimate, { ...lineup, model: 'scripted/default' }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(mixed), 'a lineup or the single agent fields, never both')
            const lineupShown = yield* kernel.invoke(skillbenchEstimate, lineup)
            assert.deepStrictEqual([lineupShown.runs, lineupShown.pairwiseMicros], [8, shown.pairwiseMicros * 2], 'each agent plays every task on both sides')
            const across = yield* kernel.invoke(skillbenchRun, { ...lineup, acceptTotalMicros: lineupShown.totalMicros })
            assert.deepStrictEqual(
              across.agents?.map(agent => [agent.label, agent.a.runs, agent.b.runs]),
              [
                ['default model', 2, 2],
                ['scripted/default', 2, 2],
              ],
            )
            assert.deepStrictEqual([across.a.runs, across.b.runs, across.model], [4, 4, null], 'the sides pool every agent')
            assert.deepStrictEqual(
              across.pairs.map(each => each.agent),
              ['default model', 'scripted/default'],
              'a pair is one agent’s two runs',
            )
            const rows = yield* kernel.invoke(skillbenchMatches, {})
            assert.deepStrictEqual(rows[0]?.agents, ['default model', 'scripted/default'])
            assert.deepStrictEqual(rows.at(-1)?.agents, ['default model'], 'a one-agent match names its agent')
            const onOne = yield* kernel.invoke(skillbenchLeaderboard, { includeDry: true, agent: 'scripted/default' })
            assert.sameDeepMembers(
              onOne.map(row => [row.player, row.matches]),
              [
                [across.a.player, 1],
                ['none', 1],
              ],
              'one agent’s board counts only the matches played on it',
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'drafts tasks and trigger cases from a skill into files for review, never overwriting one, and a match then finds them',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const v1 = yield* dirs.skill('v1', skillV1)
        const drafted = JSON.stringify({
          tasks: [{ id: 'Note 1.2', title: 'Release note', prompt: 'Write the 1.2 release note.', rubric: 'Has a summary line.\nOne bullet per change.' }],
          triggers: [
            { id: 'ask', prompt: 'Can you write up what changed for 1.2?', load: true },
            { id: 'other', prompt: 'What is a semver?', load: false },
          ],
        })
        yield* session(
          // An open project nobody trusted: drafts go to the installation, where evals loads them.
          { home: dirs.home, project: dirs.project, evals: { scratchRoot: dirs.runs, tasks: [] }, turns: [{ text: [`Here it is:\n${drafted}`] }] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const input = { source: { dir: v1 }, model: 'scripted/default', budgetMicros: 1_000_000 }

            const cheap = yield* kernel.invoke(skillbenchDraft, { ...input, budgetMicros: 1 }).pipe(Effect.exit)
            assert.isTrue(Exit.isFailure(cheap), 'a draft over its budget never calls the model')

            const first = yield* kernel.invoke(skillbenchDraft, input)
            assert.deepStrictEqual(
              first.written.map(each => [each.id, each.kind]),
              [
                ['skill-demo-note-1-2', 'task'],
                ['skill-demo-loads-ask', 'trigger'],
                ['skill-demo-skips-other', 'no-trigger'],
              ],
            )
            assert.isAbove(first.costMicros, 0)
            const file = first.written[0]?.file ?? ''
            assert.isTrue(file.startsWith(dirs.home), `an untrusted project gets no drafts: ${file}`)
            assert.include(yield* fs.readFileString(file), '"type": "judge"')

            const again = yield* kernel.invoke(skillbenchDraft, input)
            assert.deepStrictEqual([again.written, again.skipped.length], [[], 3], 'a second draft skips every file that exists')

            const shown = yield* kernel.invoke(skillbenchEstimate, { a: { dir: v1 }, repeats: 1, dry: true, budgetMicros: 1 })
            assert.sameMembers(
              [...shown.tasks],
              ['skill-demo-note-1-2', 'skill-demo-loads-ask', 'skill-demo-skips-other'],
              'the drafted files are the match’s tasks',
            )
            assert.include(shown.refusals.join('\n'), 'judge', 'the drafted task is judged, so the match needs a judge')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
