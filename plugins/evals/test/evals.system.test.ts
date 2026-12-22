import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it, vi } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { evalsBuiltin, type EvalsOptions } from '@notrecode/evals/builtin'
import {
  evalsEstimate,
  evalsHistory,
  evalsNew,
  evalsProgress,
  evalsResults,
  evalsRoutes,
  evalsRun,
  evalsTasks,
  type EvalTask,
} from '@notrecode/evals/contracts'
import { evalsPlugin } from '@notrecode/evals'
import { Host } from '@notrecode/host'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { builtin, local, type Runtime, distributionBuiltins } from '@notrecode/runtime'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Path, Schema, Stream } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** The repository's own `notre`, so a run starts the code under test rather than an installed release. */
const notre = new URL('../../../apps/cli/src/main.ts', import.meta.url).pathname

/** A home for the installation that runs the eval, and the directory its runs make their scratch homes in. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-evals-test-' })
  const runs = path.join(root, 'runs')
  yield* fs.makeDirectory(runs, { recursive: true })

  return { home: path.join(root, 'home'), runs, left: fs.readDirectory(runs) }
})

/** One process on `home` with the evals built-in switched on, starting runs with this checkout's `notre`. */
const session = <A, E>(
  options: { readonly home: string; readonly evals: EvalsOptions; readonly judgeTurns?: ReadonlyArray<{ readonly text: ReadonlyArray<string> }> },
  use: Effect.Effect<A, E, Kernel | Runtime>,
) =>
  Effect.gen(function* () {
    const host = yield* Host
    const evals: EvalsOptions = { cli: { command: host.execPath, args: ['--no-warnings', notre] }, ...options.evals }
    // A priced scripted model, so the estimate has a price to gate on; the runs themselves start their own `notre`.
    const models = builtin({
      id: 'models',
      description: 'Models with a priced scripted provider.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [
        modelsPlugin(),
        scriptedModels({ turns: options.judgeTurns ?? [], repeat: true, price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } }),
      ],
    })
    const entries = [
      ...builtinPlugins.filter(entry => entry.id !== 'evals' && entry.id !== 'models'),
      models,
      builtin({ ...evalsBuiltin, enabledByDefault: true, load: async () => [evalsPlugin(evals)] }),
    ]
    const runtime = local({ project: null, pluginLoad: 'off', builtins: () => withConfigBuiltin(entries), plugins: [] })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  })

const idle: EvalTask = {
  id: 'idle',
  title: 'A transcript that never writes the file',
  prompt: 'Create done.txt containing done.',
  files: {},
  scorers: [{ type: 'file-equals', path: 'done.txt', content: 'done\n' }],
  tokenGuess: { input: 1000, output: 100 },
  script: [{ text: ['I did nothing.'] }],
}

const untouched: EvalTask = {
  id: 'untouched',
  title: 'A task its starting files already pass',
  prompt: 'Leave keep.txt as it is.',
  files: { 'keep.txt': 'keep\n' },
  scorers: [{ type: 'file-equals', path: 'keep.txt', content: 'keep\n' }],
  tokenGuess: { input: 1000, output: 100 },
  script: [{ text: ['Nothing to do.'] }],
}

const twoCalls: EvalTask = {
  id: 'two-calls',
  title: 'A transcript that writes its file in two tool calls',
  prompt: 'Write a.txt and b.txt.',
  files: {},
  scorers: [
    { type: 'file-equals', path: 'a.txt', content: 'a\n' },
    { type: 'file-equals', path: 'b.txt', content: 'b\n' },
  ],
  tokenGuess: { input: 1000, output: 100 },
  script: [
    {
      toolCalls: [
        { id: 'c1', name: 'shell_run', params: { command: 'echo a > a.txt' } },
        { id: 'c2', name: 'shell_run', params: { command: 'echo b > b.txt' } },
      ],
    },
    { text: ['Both written.'] },
  ],
}

// Each run starts `notre` three times on its own scratch home (budget, turn, usage): about 3 s each on an Apple M4.
// Measured 76.7 s on build-box (12 cores, three system files in parallel) for the zero-token test that starts nine
// `notre` processes; CircleCI's 4-vCPU runner hit the old 120 s cap (pipeline 1107, system-2). 240 s is that 76.7 s plus
// the CI box's roughly 3x, so a machine that is merely slow reports nothing red and a hang still fails.
const timeout = 240_000

describe('evals', () => {
  it.live(
    'runs the built-in tasks dry at zero tokens, each in a scratch home removed afterwards, and stores one row per run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const tasks = yield* kernel.invoke(evalsTasks, {})
            assert.deepStrictEqual(
              tasks.tasks.map(entry => [entry.task.id, entry.source]),
              [
                ['create-file', 'built-in'],
                ['bump-version', 'built-in'],
                ['fix-typo', 'built-in'],
              ],
            )

            const plan = { configs: [{ label: 'executor', preset: 'executor' }], dry: true, budgetMicros: 1 }
            const estimate = yield* kernel.invoke(evalsEstimate, plan)
            assert.deepStrictEqual([estimate.runs.length, estimate.totalMicros, estimate.refusals], [3, 0, []], 'a dry run costs nothing')

            const ran = yield* kernel.invoke(evalsRun, { ...plan, acceptTotalMicros: 0 })
            assert.deepStrictEqual(
              ran.results.map(row => [row.task, row.config, row.preset, row.pass, row.detail, row.costMicros]),
              [
                ['create-file', 'executor', 'executor', true, '', 0],
                ['bump-version', 'executor', 'executor', true, '', 0],
                ['fix-typo', 'executor', 'executor', true, '', 0],
              ],
            )
            assert.deepInclude(ran.summary[0], { config: 'executor', runs: 3, passed: 3, costMicros: 0 })
            assert.deepStrictEqual(yield* dirs.left, [], 'every scratch home and workspace is removed after its run')

            const stored = yield* kernel.invoke(evalsResults, {})
            assert.strictEqual(stored.evalId, ran.evalId)
            assert.deepStrictEqual(stored.results, ran.results, 'the table reads back what the run stored')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a run works in its own workspace, never the project the server or the calling agent’s shell names',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-evals-project-' })
        // What an installed `notre serve` unit and an agent turn's shell export to everything they start.
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.stubEnv('NOTRECODE_PROJECT', project).stubEnv('NOTRE_PROJECT', project)),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        )
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [twoCalls] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, {
              tasks: ['two-calls'],
              configs: [{ label: 'default' }],
              dry: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepStrictEqual(yield* fs.readDirectory(project), [], 'the open project is untouched')
            assert.deepStrictEqual(
              ran.results.map(row => [row.pass, row.detail]),
              [[true, '']],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'installs a skill in the run’s own home or runs without one, records the skills the turn loaded, and keeps the reply and changed files',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const trigger: EvalTask = {
          id: 'trigger',
          title: 'Loads the demo skill, then writes out.txt',
          prompt: 'Write out.txt.',
          files: { 'keep.txt': 'keep\n' },
          scorers: [
            { type: 'skill-loaded', name: 'demo' },
            { type: 'file-equals', path: 'out.txt', content: 'x\n' },
          ],
          tokenGuess: { input: 1000, output: 100 },
          script: [
            { toolCalls: [{ id: 'c1', name: 'skills_get', params: { name: 'demo' } }] },
            { toolCalls: [{ id: 'c2', name: 'shell_run', params: { command: 'echo x > out.txt' } }] },
            { text: ['Done.'] },
          ],
        }
        const files = { 'SKILL.md': '---\nname: demo\ndescription: Write out.txt files.\n---\nWrite x.\n' }
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [trigger] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, {
              configs: [
                { label: 'installed', skill: { name: 'demo', files, mode: 'installed' } },
                { label: 'none', skill: 'none' },
              ],
              dry: true,
              keep: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepStrictEqual(
              ran.results.map(row => [row.config, row.skill, row.skillMode, row.skillsLoaded, row.pass]),
              [
                ['installed', 'demo', 'installed', ['demo'], true],
                ['none', null, null, [], false],
              ],
              'the installed skill loads; with no skill the same call finds nothing',
            )
            assert.isString(ran.results[0]?.skillHash)
            assert.deepStrictEqual(ran.results[0]?.submission, { reply: 'Done.', files: { 'out.txt': 'x\n' }, truncated: false })
            assert.deepStrictEqual(yield* dirs.left, [])
            const stored = yield* kernel.invoke(evalsResults, { evalId: ran.evalId })
            assert.deepStrictEqual(stored.results, ran.results, 'skills and submissions read back')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'gives each run its own copy of an account’s credential file, signed in under the same id, keeps a rotated one, and registers an API-key account by its reference',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = path.join(path.dirname(dirs.runs), 'codex-source')
        yield* fs.makeDirectory(source, { recursive: true })
        const credentials = path.join(source, 'auth.json')
        yield* fs.writeFileString(credentials, '{"original":true}\n')
        // The run reads its copy (the profile sits beside the run's home), then rotates it as a CLI refreshing a token would.
        const copy = '"$NOTRECODE_HOME/../profiles/codex-eval/auth.json"'
        const rotates: EvalTask = {
          id: 'rotates',
          title: 'Reads and rotates the account copy',
          prompt: 'Copy the credential file.',
          files: {},
          scorers: [
            { type: 'file-equals', path: 'seen.json', content: '{"original":true}\n' },
            { type: 'file-equals', path: 'api.txt', content: '1\n' },
          ],
          tokenGuess: { input: 1000, output: 100 },
          script: [
            {
              toolCalls: [
                {
                  id: 'c1',
                  name: 'shell_run',
                  params: {
                    command: `cat ${copy} > seen.json && printf '{"rotated":true}\\n' > ${copy} && "${process.execPath}" --no-warnings ${notre} accounts list --json | grep -c '"id": "go-eval"' > api.txt`,
                  },
                },
              ],
            },
            { text: ['Done.'] },
          ],
        }
        yield* session(
          {
            home: dirs.home,
            evals: {
              scratchRoot: dirs.runs,
              tasks: [rotates],
              accounts: [
                { id: 'codex-eval', kind: 'codex', credentials },
                // An API-key account is registered by its secret reference: the run resolves it, nothing is copied.
                { id: 'go-eval', kind: 'api', provider: 'opencode-go', secret: 'secret:EVAL_GO_KEY' },
              ],
            },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, { configs: [{ label: 'plain' }], dry: true, budgetMicros: 1, acceptTotalMicros: 0 })
            assert.deepStrictEqual(
              ran.results.map(row => [row.task, row.pass, row.detail]),
              [['rotates', true, '']],
            )
            assert.strictEqual(yield* fs.readFileString(credentials), '{"rotated":true}\n', 'a credential the CLI rotated is written back')
            assert.deepStrictEqual(yield* dirs.left, [], 'the copy goes with the scratch home')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'runs a configuration on one subscription account: priced at zero, signed in alone, and refused for an unknown or API account or another CLI',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = path.join(path.dirname(dirs.runs), 'claude-source')
        yield* fs.makeDirectory(source, { recursive: true })
        const credentials = path.join(source, 'credentials.json')
        yield* fs.writeFileString(credentials, '{"claude":true}\n')
        const list = `"${process.execPath}" --no-warnings ${notre} accounts list --json`
        const alone: EvalTask = {
          id: 'alone',
          title: 'Sees only its own account',
          prompt: 'List the accounts.',
          files: {},
          scorers: [
            { type: 'file-equals', path: 'own.txt', content: '1\n' },
            { type: 'file-equals', path: 'other.txt', content: '0\n' },
            // Codex and OpenCode read `~/.agents/skills`: the person's own skills must not reach a run.
            // A warm Claude Code session waits ten minutes for a next turn that never comes: a run keeps none.
            { type: 'file-contains', path: 'warm.txt', text: 'agent-runtimes.claudeSessions = false' },
            { type: 'command', run: `case "$(cat user.txt)" in ${dirs.runs}/*) exit 0;; *) exit 1;; esac` },
          ],
          tokenGuess: { input: 1000, output: 100 },
          script: [
            {
              toolCalls: [
                {
                  id: 'c1',
                  name: 'shell_run',
                  params: {
                    command: `${list} | grep -c '"id": "claude-eval"' > own.txt; ${list} | grep -c '"id": "go-eval"' > other.txt; echo "$HOME" > user.txt; "${process.execPath}" --no-warnings ${notre} config get agent-runtimes.claudeSessions > warm.txt; true`,
                  },
                },
              ],
            },
            { text: ['Done.'] },
          ],
        }
        yield* session(
          {
            home: dirs.home,
            evals: {
              scratchRoot: dirs.runs,
              tasks: [alone],
              accounts: [
                { id: 'claude-eval', kind: 'claude', credentials },
                { id: 'go-eval', kind: 'api', provider: 'opencode-go', secret: 'secret:EVAL_GO_KEY' },
              ],
            },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The form's routes: the CLI account by id and its models, never its credential path; API accounts are not routes.
            const routes = yield* kernel.invoke(evalsRoutes, {})
            assert.deepStrictEqual(
              routes.accounts.map(account => [account.id, account.kind, account.agent, account.judges, account.models.includes('opus')]),
              [['claude-eval', 'claude', 'claude-code', true, true]],
            )
            assert.notInclude(JSON.stringify(routes), credentials)
            assert.isAbove(routes.models.length, 0)
            // No model and no price: a subscription run spends quota, so it estimates at zero and is not refused.
            const estimate = yield* kernel.invoke(evalsEstimate, { configs: [{ label: 'sub', account: 'claude-eval' }], budgetMicros: 1 })
            assert.deepStrictEqual(estimate.refusals, [])
            assert.strictEqual(estimate.totalMicros, 0)
            const refused = yield* kernel.invoke(evalsEstimate, {
              configs: [
                { label: 'ghost', account: 'nobody' },
                { label: 'api', account: 'go-eval', model: 'm' },
                { label: 'mixed', account: 'claude-eval', agent: 'codex' },
              ],
              budgetMicros: 1,
            })
            assert.include(refused.refusals.join('\n'), 'no account of evals.accounts or AI accounts is called nobody')
            assert.include(refused.refusals.join('\n'), 'names the API account go-eval')
            assert.include(refused.refusals.join('\n'), 'runs the codex agent on the claude account claude-eval')
            const ran = yield* kernel.invoke(evalsRun, {
              configs: [{ label: 'sub', account: 'claude-eval' }],
              dry: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepStrictEqual(
              ran.results.map(row => [row.task, row.pass, row.detail]),
              [['alone', true, '']],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'plays two accounts at the same time when asked, and never two runs on one login, even under two account ids',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.dirname(dirs.runs)
        const login = (name: string) => Effect.as(fs.writeFileString(path.join(root, name), '{"claude":true}\n'), path.join(root, name))
        const [first, second] = [yield* login('first.json'), yield* login('second.json')]
        // Each run blocks on the pipe until the other opens its end: both finish only when they overlap.
        const pipe = path.join(root, 'pipe')
        const meet: EvalTask = {
          ...untouched,
          id: 'meet',
          scorers: [
            {
              type: 'command',
              run: `mkfifo ${pipe} 2>/dev/null; if mkdir ${pipe}.claim 2>/dev/null; then cat ${pipe} >/dev/null; else echo x > ${pipe}; fi`,
              timeoutSeconds: 90,
            },
          ],
        }
        yield* session(
          {
            home: dirs.home,
            evals: {
              scratchRoot: dirs.runs,
              tasks: [meet, untouched],
              accounts: [
                { id: 'one', kind: 'claude', credentials: first },
                { id: 'two', kind: 'claude', credentials: second },
                { id: 'one-again', kind: 'claude', credentials: first },
              ],
            },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const play = (key: string, task: string, accounts: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                const following = yield* Deferred.make<void>()
                const watched = yield* kernel.stream(evalsProgress, { key }).pipe(
                  Stream.tap(() => Deferred.succeed(following, undefined)),
                  Stream.dropWhile(progress => progress === null),
                  Stream.takeUntil(progress => progress === null),
                  Stream.runCollect,
                  Effect.forkChild,
                )
                yield* Deferred.await(following)
                const ran = yield* kernel.invoke(evalsRun, {
                  tasks: [task],
                  configs: accounts.map(account => ({ label: account, account })),
                  dry: true,
                  parallel: true,
                  budgetMicros: 1,
                  acceptTotalMicros: 0,
                  progressKey: key,
                })
                const most = Math.max(...[...(yield* Fiber.join(watched))].map(progress => progress?.running.length ?? 0))

                return { rows: ran.results.map(row => [row.config, row.pass, row.detail]), most }
              })
            assert.deepStrictEqual(yield* play('apart', 'meet', ['one', 'two']), {
              rows: [
                ['one', true, ''],
                ['two', true, ''],
              ],
              most: 2,
            })
            assert.deepStrictEqual(yield* play('same', 'untouched', ['one', 'one-again']), {
              rows: [
                ['one', true, ''],
                ['one-again', true, ''],
              ],
              most: 1,
            })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'scores a run whose files differ as failed, and refuses a plan above the accepted total or an unpriced real run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [idle, untouched] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // A turn that never ran is not graded: its untouched fixture would otherwise pass `untouched`.
            const unrun = yield* kernel.invoke(evalsRun, {
              tasks: ['untouched'],
              configs: [{ label: 'broken', preset: 'nobody' }],
              dry: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepInclude(unrun.results[0], { task: 'untouched', pass: false, score: 0, scores: [] })
            assert.include(unrun.results[0]?.detail ?? '', 'did not run')
            // A role template brings its preset: the cheap executor runs under the executor preset.
            const ran = yield* kernel.invoke(evalsRun, {
              tasks: ['idle'],
              configs: [{ label: 'cheap', template: 'cheap-executor' }],
              dry: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepStrictEqual(
              ran.results.map(row => [row.task, row.preset, row.pass]),
              [['idle', 'executor', false]],
            )
            const unknown = yield* kernel.invoke(evalsEstimate, { configs: [{ label: 'who', template: 'nobody' }], dry: true, budgetMicros: 1 })
            assert.include(unknown.refusals.join('\n'), 'nobody')
            // A subscription model has no price of its own: an explicit API-equivalent price gates it.
            const subscription = yield* kernel.invoke(evalsEstimate, {
              configs: [{ label: 'luna', agent: 'codex', model: 'gpt-6-luna', price: { inputPerMillion: 100_000, outputPerMillion: 500_000 } }],
              budgetMicros: 1_000_000,
            })
            assert.deepStrictEqual(subscription.refusals, [])
            assert.isAbove(subscription.totalMicros, 0)
            assert.include(ran.results[0]?.detail ?? '', 'done.txt')

            const unpriced = yield* Effect.flip(
              kernel.invoke(evalsRun, { configs: [{ label: 'nowhere', model: 'nowhere/model' }], budgetMicros: 1_000_000, acceptTotalMicros: 1_000_000 }),
            )
            assert.strictEqual(unpriced._tag, 'EvalRefused')
            assert.include(unpriced.hint, 'evals.estimate')
            const estimate = yield* kernel.invoke(evalsEstimate, { configs: [{ label: 'nowhere', model: 'nowhere/model' }], budgetMicros: 1_000_000 })
            assert.include(estimate.refusals.join('\n'), 'nowhere/model')
            assert.include(estimate.refusals.join('\n'), 'notre config set models.prices', 'the refusal names a setting notre config knows')
            // A priced model: the estimate is shown before the run, and a run above the accepted total never starts.
            const priced = { configs: [{ label: 'flash', model: 'scripted/default' }], budgetMicros: 1_000_000 }
            const shown = yield* kernel.invoke(evalsEstimate, priced)
            assert.isAbove(shown.totalMicros, 0)
            assert.deepStrictEqual(shown.refusals, [])
            const above = yield* Effect.flip(kernel.invoke(evalsRun, { ...priced, acceptTotalMicros: shown.totalMicros - 1 }))
            assert.strictEqual(above._tag, 'EvalRefused')
            assert.include(above.hint, `acceptTotalMicros: ${shown.totalMicros}`)
            assert.deepStrictEqual(yield* dirs.left, [], 'a refused plan never made a scratch home')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'grades a run with weighted scorers and a judge on its own budget, and records the judge model and its spend',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const plan: EvalTask = {
          id: 'plan',
          title: 'A plan judged by rubric',
          prompt: 'Plan the split of utils.ts.\nDo not edit files.',
          files: { 'utils.ts': 'export const a = 1\n' },
          scorers: [
            { type: 'judge', rubric: 'Each chunk names its failing-first test.', weight: 2 },
            { type: 'file-equals', path: 'utils.ts', content: 'export const a = 1\n' },
            { type: 'command', run: 'test ! -e PLAN.md' },
          ],
          threshold: 0.8,
          tokenGuess: { input: 1000, output: 100 },
          script: [{ text: ['1. Move a to a.ts; test: a.test.ts fails first.'] }],
        }
        yield* session(
          // The installation's own scripted model is the judge: it answers the verdict, at the priced rate.
          {
            home: dirs.home,
            evals: { scratchRoot: dirs.runs, tasks: [plan] },
            judgeTurns: [{ text: ['```json\n{"score": 0.7, "reason": "one chunk has no test"}\n```'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const base = { configs: [{ label: 'planner' }], dry: true, budgetMicros: 1 }
            const unjudged = yield* kernel.invoke(evalsEstimate, base)
            assert.include(unjudged.refusals.join('\n'), 'judge: { model, budgetMicros }', 'a judge scorer needs a judge model')
            const tight = yield* kernel.invoke(evalsEstimate, { ...base, judge: { model: 'scripted/default', budgetMicros: 1 } })
            assert.isAbove(tight.judgeMicros, 1)
            assert.include(tight.refusals.join('\n'), 'raise judge.budgetMicros', 'the judge has a hard budget of its own')

            const judge = { model: 'scripted/default', budgetMicros: 1_000_000 }
            const shown = yield* kernel.invoke(evalsEstimate, { ...base, judge })
            assert.deepStrictEqual(shown.refusals, [])
            assert.strictEqual(shown.totalMicros, shown.judgeMicros, 'a dry run spends only on its judge')
            const ran = yield* kernel.invoke(evalsRun, { ...base, judge, acceptTotalMicros: shown.totalMicros })
            const row = ran.results[0]
            assert.deepStrictEqual(
              row?.scores.map(line => [line.type, line.score, line.weight]),
              [
                ['judge', 0.7, 2],
                ['file-equals', 1, 1],
                ['command', 1, 1],
              ],
            )
            assert.strictEqual(row?.score, (0.7 * 2 + 1 + 1) / 4)
            assert.isTrue(row?.pass, '0.85 reaches the 0.8 threshold')
            assert.strictEqual(row?.judgeModel, 'scripted/default')
            assert.isAbove(row?.judgeCostMicros ?? 0, 0, 'the judge call is priced and recorded apart from the run')
            assert.include(row?.detail ?? '', 'one chunk has no test')
            assert.deepInclude(ran.summary[0], { config: 'planner', runs: 1, passed: 1 })
            const stored = yield* kernel.invoke(evalsResults, {})
            assert.deepStrictEqual(stored.results, ran.results, 'scores and the judge read back from the table')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'scaffolds a task file with evals.new that runs dry at once, and records the task and role hashes the history compares by',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [] }, judgeTurns: [{ text: ['{"score": 0.9, "reason": "a short usage section"}'] }] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const created = yield* kernel.invoke(evalsNew, { name: 'usage-docs' })
            assert.match(created.file, /evals\/usage-docs\.eval\.json$/, 'no project is open: it goes to the installation')
            const again = yield* Effect.flip(kernel.invoke(evalsNew, { name: 'usage-docs' }))
            assert.strictEqual(again._tag, 'EvalRefused', 'an existing task file is never overwritten')

            const listed = yield* kernel.invoke(evalsTasks, {})
            assert.deepStrictEqual(
              listed.tasks.map(entry => [entry.task.id, entry.source]),
              [['usage-docs', created.file]],
            )
            const hash = listed.tasks[0]?.hash ?? ''
            const judge = { model: 'scripted/default', budgetMicros: 1_000_000 }
            const plan = { configs: [{ label: 'exec', template: 'executor' }], dry: true, budgetMicros: 1, judge }
            const shown = yield* kernel.invoke(evalsEstimate, plan)
            assert.deepStrictEqual(shown.refusals, [])
            const ran = yield* kernel.invoke(evalsRun, { ...plan, acceptTotalMicros: shown.totalMicros })
            assert.deepInclude(ran.results[0], { task: 'usage-docs', pass: true, role: 'executor', taskHash: hash, skillHash: null })
            assert.match(ran.results[0]?.roleHash ?? '', /^[0-9a-f]{64}$/)

            // An edited task file is a new hash: the history keeps both, so a changed task never compares as the same one.
            yield* fs.writeFileString(created.file, (yield* fs.readFileString(created.file)).replace('"threshold": 0.8', '"threshold": 0.7'))
            const rerun = yield* kernel.invoke(evalsRun, { ...plan, acceptTotalMicros: shown.totalMicros })
            const history = yield* kernel.invoke(evalsHistory, { task: 'usage-docs' })
            assert.deepStrictEqual(
              history.map(row => [row.evalId, row.config, row.passed, row.runs]),
              [
                [rerun.evalId, 'exec', 1, 1],
                [ran.evalId, 'exec', 1, 1],
              ],
            )
            assert.notStrictEqual(history[0]?.taskHash, history[1]?.taskHash)
            assert.strictEqual(history[0]?.roleHash, history[1]?.roleHash, 'the role did not change')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'no person answers in an eval: the run turns questions off, and a turn past its time limit is stopped and scored 0',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A question would park the turn until its time limit: the run's home turns questions off, so the agent never has the tool.
        const asks: EvalTask = {
          id: 'asks',
          title: 'Reads whether questions are on in its home',
          prompt: 'Record the questions setting.',
          files: {},
          scorers: [{ type: 'file-contains', path: 'questions.txt', text: 'agent-loop.questions = {"enabled":false}' }],
          tokenGuess: { input: 1000, output: 100 },
          script: [
            {
              toolCalls: [
                {
                  id: 'c1',
                  name: 'shell_run',
                  params: { command: `"${process.execPath}" --no-warnings ${notre} config get agent-loop.questions > questions.txt` },
                },
              ],
            },
            { text: ['Done.'] },
          ],
        }
        const slow: EvalTask = {
          id: 'slow',
          title: 'A turn that outlives its time limit',
          prompt: 'Wait.',
          files: {},
          scorers: [{ type: 'command', run: 'true' }],
          tokenGuess: { input: 1000, output: 100 },
          script: [{ toolCalls: [{ id: 'c1', name: 'shell_run', params: { command: 'sleep 60' } }] }, { text: ['Done.'] }],
        }
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [asks, slow] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, { configs: [{ label: 'plain' }], dry: true, budgetMicros: 1, acceptTotalMicros: 0, timeoutSeconds: 20 })
            assert.deepInclude(ran.results[0], { task: 'asks', pass: true }, `no question can park the turn: ${ran.results[0]?.detail}`)
            assert.deepInclude(ran.results[1], { task: 'slow', pass: false, score: 0, stopped: 'timeout' })
            assert.include(ran.results[1]?.detail ?? '', 'timed out after 20 s')
            assert.deepStrictEqual(yield* dirs.left, [], 'a stopped turn leaves no scratch home behind')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'stops a turn whose streamed output, at the configuration’s price, would pass the run’s budget, and records it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // 4 000 characters of prose, then a call that would hold the turn for a minute: the guard stops it at the prose.
        const chatty: EvalTask = {
          id: 'chatty',
          title: 'A turn that writes far past its budget',
          prompt: 'Write a lot.',
          files: {},
          scorers: [{ type: 'command', run: 'true' }],
          tokenGuess: { input: 10, output: 10 },
          script: [{ text: ['x'.repeat(4_000)] }, { toolCalls: [{ id: 'c1', name: 'shell_run', params: { command: 'sleep 60' } }] }, { text: ['Done.'] }],
        }
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [chatty] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // 1 000 µ$ an output token at the API rate, and a 100 000 µ$ budget: 100 tokens of output pass it.
            const priced = { label: 'priced', price: { inputPerMillion: 0, outputPerMillion: 1_000_000_000 } }
            const ran = yield* kernel.invoke(evalsRun, { configs: [priced], dry: true, budgetMicros: 100_000, acceptTotalMicros: 0, timeoutSeconds: 50 })
            assert.deepInclude(ran.results[0], { task: 'chatty', pass: false, score: 0, stopped: 'budget' }, ran.results[0]?.detail)
            assert.include(ran.results[0]?.detail ?? '', "would pass the run's budget of 100000 µ$")
            assert.deepStrictEqual(
              (yield* kernel.invoke(evalsResults, {})).results.map(row => row.stopped),
              ['budget'],
            )
            assert.deepStrictEqual(yield* dirs.left, [], 'a stopped turn leaves no scratch home behind')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'stops the run home’s process supervisor before removing the home, so what it still writes cannot fail the cleanup',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const host = yield* Host
        const fs = yield* FileSystem.FileSystem
        const pidFile = `${dirs.runs}/../supervised.pid`
        // A supervised process outlives the turn and keeps creating files in the workspace while the run removes it.
        const writer: EvalTask = {
          id: 'writer',
          title: 'Starts a process that keeps writing',
          prompt: 'Start the writer.',
          files: {},
          scorers: [{ type: 'command', run: 'true' }],
          tokenGuess: { input: 10, output: 10 },
          script: [
            {
              toolCalls: [
                {
                  id: 'c1',
                  name: 'processes_start',
                  params: { name: 'writer', command: `echo $$ > "${pidFile}"; i=0; while :; do i=$((i+1)); : > tick-$i; done` },
                },
              ],
            },
            { text: ['Started.'] },
          ],
        }
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [writer] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, { configs: [{ label: 'plain' }], dry: true, budgetMicros: 1, acceptTotalMicros: 0 })
            assert.deepInclude(ran.results[0], { task: 'writer', pass: true }, ran.results[0]?.detail)
            assert.deepStrictEqual(yield* dirs.left, [], 'the scratch home is removed')
          }),
        )
        const pid = Number((yield* fs.readFileString(pidFile)).trim())
        assert.isFalse(yield* host.isAlive(pid), 'the process the run started is stopped with its home')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a configuration enables plugins and sets settings in each run’s home, and each row counts the turn’s tool calls',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, evals: { scratchRoot: dirs.runs, tasks: [twoCalls] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const ran = yield* kernel.invoke(evalsRun, {
              configs: [
                { label: 'codemode', plugins: ['codemode'], settings: { 'codemode.toolMode': 'both', 'codemode.prestart': false } },
                { label: 'bad-setting', plugins: ['codemode'], settings: { 'codemode.toolMode': 'sometimes' } },
              ],
              dry: true,
              budgetMicros: 1,
              acceptTotalMicros: 0,
            })
            assert.deepStrictEqual(
              ran.results.map(row => [row.config, row.pass, row.toolCalls]),
              [
                ['codemode', true, 2],
                ['bad-setting', false, 0],
              ],
            )
            assert.include(ran.results[1]?.detail ?? '', 'codemode.toolMode', 'a setting the run home refuses is named in the row')
            assert.deepInclude(ran.summary[0], { config: 'codemode', toolCalls: 2 })
            const stored = yield* kernel.invoke(evalsResults, {})
            assert.deepStrictEqual(stored.results, ran.results, 'the tool-call count reads back')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
