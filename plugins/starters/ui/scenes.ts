import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { StarterTask } from '../src/contracts.ts'

/**
 * The empty thread's starter tasks (`plugins/starters/src/ui/starters.ts`) above the composer: a project's three tasks, a
 * projectless installation that answers none, the read in flight and a refused project, on a desktop and on a phone.
 */

const tasks: ReadonlyArray<StarterTask> = [
  { id: 'run-tests', title: 'Run the test suite and fix what fails', prompt: 'Run `pnpm test` and fix the first failure.', source: 'scripts' },
  {
    id: 'todo-src/queue.ts:2',
    title: 'Fix the TODO in src/queue.ts:2',
    prompt: 'src/queue.ts:2 says: queue drains twice on restart. Fix it and add a test.',
    source: 'todos',
  },
  { id: 'explain-project', title: 'Explain this project: Widget', prompt: 'Read the README and explain how Widget is built.', source: 'readme' },
]

const list = (output: { readonly project: string | null; readonly tasks: ReadonlyArray<StarterTask> }) => ({
  operation: 'starters.list',
  reply: { ok: true as const, output: { ...output, unreadable: 0 } },
})

export default defineScenes({
  plugin: 'starters',
  scenes: [
    {
      id: 'starters-empty',
      label: 'An installation without a project offers no task',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [list({ project: null, tasks: [] })],
    },
    { id: 'starters-loading', label: 'The tasks are still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'starters-error',
      label: 'The project could not be read: the composer stays alone',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'starters.list', reply: { ok: false, error: 'StartersProjectNotFound' } }],
    },
    {
      id: 'starters-populated',
      label: "Three tasks from the project's scripts, TODOs and README",
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list({ project: '/dev/widget', tasks })],
    },
    { id: 'starters-phone', label: 'The same tasks on a phone', state: 'phone', viewport: 'phone', fixtures: [list({ project: '/dev/widget', tasks })] },
  ],
})
