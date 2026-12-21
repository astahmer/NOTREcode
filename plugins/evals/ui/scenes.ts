import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Evals panel's scenes (`plugins/evals/src/ui/evals.ts`): the tasks an install has and the stored results, one row
 * per task and configuration, as `evals.tasks` and `evals.history` send them. A scene answers those operations with
 * these outputs, so the browser showcase and the screenshot runner render the same values through the real component.
 */

const scorer = { type: 'command', run: 'node --test' }

const tasks = {
  ok: true as const,
  output: {
    tasks: [
      {
        task: {
          id: 'fix-failing-test',
          title: 'Fix the bug a failing test shows',
          prompt: 'Fix it.',
          scorers: [scorer],
          threshold: 1,
          tokenGuess: { input: 50_000, output: 3_000 },
        },
        source: '/repo/.notrecode/evals/fix-failing-test.eval.json',
        hash: 'a'.repeat(64),
      },
      {
        task: {
          id: 'plan-lockout',
          title: 'Plan a feature without building it',
          prompt: 'Plan it.',
          scorers: [scorer, scorer, scorer],
          threshold: 0.7,
          tokenGuess: { input: 40_000, output: 3_000 },
        },
        source: '/repo/.notrecode/evals/plan-lockout.eval.json',
        hash: 'b'.repeat(64),
      },
    ],
    skipped: [],
  },
}

const result = (task: string, config: string, passed: number, score: number) => ({
  evalId: 'mxabwm4i-fzyz',
  at: 1_766_000_000_000,
  task,
  config,
  model: 'opencode-go/deepseek-v4.1-flash',
  role: config,
  taskHash: 'a'.repeat(64),
  roleHash: 'c'.repeat(64),
  skillHash: null,
  dry: false,
  runs: 1,
  passed,
  score,
  costMicros: 5_301,
  costEstimated: false,
  millis: 75_000,
})

const history = {
  ok: true as const,
  output: [
    result('fix-failing-test', 'executor', 1, 1),
    result('fix-failing-test', 'cheap-executor', 1, 1),
    { ...result('plan-lockout', 'executor', 0, 0.42), costEstimated: true },
    result('plan-lockout', 'planner', 1, 0.86),
  ],
}

export default defineScenes({
  plugin: 'evals',
  scenes: [
    {
      id: 'evals-empty',
      label: 'Built-in tasks, no result yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'evals.tasks', reply: tasks },
        { operation: 'evals.history', reply: { ok: true, output: [] } },
      ],
    },
    {
      id: 'evals-loading',
      label: 'Reading the tasks and results',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'evals-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'evals.tasks', reply: tasks },
        { operation: 'evals.history', reply: { ok: false, error: 'EvalFailure: the eval results could not be read — check the SQLite file' } },
      ],
    },
    {
      id: 'evals-populated',
      label: 'Tasks and their scores per configuration',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'evals.tasks', reply: tasks },
        { operation: 'evals.history', reply: history },
      ],
    },
    {
      id: 'evals-phone',
      label: 'Tasks and scores on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'evals.tasks', reply: tasks },
        { operation: 'evals.history', reply: history },
      ],
    },
  ],
})
