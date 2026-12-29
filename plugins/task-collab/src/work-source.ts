import { TextKit } from '@notrecode/runtime-contracts/text'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { WorkSources, type SourceLine } from '@notrecode/workstream/sources'
import { Effect } from 'effect'
import { type Task, tasksList, tasksWatch } from './contracts.ts'

/** Where a shared task stands, in words, without its title: whoever reads the line may not be allowed to read the item. */
const wordsOf = (task: Task) => {
  if (task.state === 'completed') return 'Shared task verified'
  const agents = `${String(task.activeContributors)} of ${TextKit.plural({ count: task.maxContributors, one: 'agent' })}`
  if (task.state === 'verifying') return `Shared task · ${agents}, checks running`
  if (task.lastVerification === 'failed') return `Shared task · ${agents}, last checks failed`
  if (task.activeContributors > 0) return `Shared task · ${agents}`
  return task.contributions === 0 ? 'Shared task · open, nobody has it yet' : 'Shared task · open, nobody on it now'
}

/** Shared tasks in the joined work list: a task is a line under its backlog item, never a second row for the same work. */
const read = Effect.gen(function* () {
  const tasks = yield* (yield* Kernel).invoke(tasksList, {})

  return {
    lines: tasks
      .filter(task => task.state !== 'cancelled')
      .map((task): SourceLine => ({ of: { source: 'backlog', id: task.id }, text: wordsOf(task), over: task.state === 'completed' })),
  }
})

export const tasksWorkSource = WorkSources.defineWorkSource({ source: { id: 'task-collab', title: 'Shared tasks', icon: 'users', watch: tasksWatch.id }, read })
