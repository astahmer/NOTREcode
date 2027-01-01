// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Option } from 'effect'
import type { SuggestedTask } from '../src/contracts.ts'
import { suggestedTasksItem } from '../src/ui-metadata.ts'
import suggestedTasksIsland, {
  CopyPrompt,
  LoadCard,
  StartTasks,
  SuggestedTasks,
  SuggestedTasksMessage,
  SuggestedTasksNoDeps,
  tasksFromParams,
} from '../src/ui/suggested-tasks.ts'

/**
 * The suggested task card (`timeline.part:delegation.suggestedTasks`): one row per task with its title, the first
 * prompt line, Start session, Do it here and Options; Start all with two or more open tasks; a started row says Started
 * and opens its thread. Every button drives the card's typed message and command, never a simulated click.
 */

const threadId = 't-parent'
const messageId = 'm-card'

const tasks: ReadonlyArray<SuggestedTask> = [
  { id: 'task-1', title: 'Add the changelog', prompt: 'Write the changelog entry.\nKeep it short.' },
  { id: 'task-2', title: 'Fix the test', prompt: 'Find why the test is red.', folder: '/work/project' },
]

const loaded = (over: { readonly started?: Record<string, string>; readonly tasks?: ReadonlyArray<SuggestedTask> } = {}) =>
  SuggestedTasksMessage.Loaded({
    threadId,
    messageId,
    tasks: [...(over.tasks ?? tasks)],
    started: over.started ?? {},
  })

const card = (over: { readonly started?: Record<string, string>; readonly tasks?: ReadonlyArray<SuggestedTask> } = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SuggestedTasksNoDeps, {})
    s.expectHas(LoadCard.make()).resolve(LoadCard, loaded(over))

    return s
  })

const row = (taskId: string) => Locator.attr('data-task', taskId)
const partOf = (taskId: string, name: string) => Locator.inside(row(taskId), Locator.attr('data-part', name))

describe('the suggested task card', () => {
  it.effect('its slot item draws the delegation.suggestedTasks part and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(suggestedTasksItem, {
        _tag: 'SlotItem',
        plugin: 'delegation',
        slot: 'timeline.part:delegation.suggestedTasks',
        id: 'delegation.suggestedTasks',
        title: 'Suggested tasks',
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/suggested-tasks' },
      })
      assert.strictEqual(suggestedTasksIsland.component, SuggestedTasks)
      assert.strictEqual(suggestedTasksIsland.events, IslandEvents)
    }),
  )

  it.effect('draws one row per task with its title and first prompt line, and Start all only with two or more open tasks', () =>
    Effect.gen(function* () {
      const s = yield* card()
      s.expect(Locator.attr('data-task')).toHaveCount(2)
      s.expect(partOf('task-1', 'task-title')).toHaveText('Add the changelog')
      s.expect(partOf('task-1', 'task-prompt')).toHaveText('Write the changelog entry.')
      s.expect(partOf('task-2', 'task-title')).toHaveText('Fix the test')
      s.expect(partOf('task-2', 'task-prompt')).toHaveText('Find why the test is red.')
      s.expect(partOf('task-1', 'task-start')).toHaveText('Start session')
      s.expect(partOf('task-1', 'task-here')).toHaveText('Do it here')
      s.expect(partOf('task-1', 'task-options')).toExist()
      s.expect(Locator.attr('data-part', 'start-all')).toHaveText('Start all')
      // The Options menu names every choice, with Start in its own workspace first.
      s.expect(partOf('task-1', 'option-workspace')).toHaveText('Start in its own workspace')
      s.expect(partOf('task-1', 'option-here')).toHaveText('Do it here')
      s.expect(partOf('task-1', 'option-copy')).toHaveText('Copy prompt')

      const oneStarted = yield* card({ started: { 'task-1': 't-started' } })
      oneStarted.expect(Locator.attr('data-part', 'start-all')).toBeAbsent()
      oneStarted.expect(partOf('task-1', 'task-started')).toHaveText('Started')
      oneStarted.expect(partOf('task-1', 'task-start')).toBeAbsent()
      oneStarted.expect(partOf('task-2', 'task-start')).toHaveText('Start session')

      const allStarted = yield* card({ started: { 'task-1': 't-a', 'task-2': 't-b' } })
      allStarted.expect(Locator.attr('data-part', 'start-all')).toBeAbsent()
      allStarted.expect(partOf('task-2', 'task-started')).toHaveText('Started')
    }),
  )

  it.effect('every button dispatches its typed command: Start session, Do it here, Start all, Options and Copy prompt', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SuggestedTasksNoDeps, {})
      s.resolve(LoadCard, loaded())
      s.send(SuggestedTasksMessage.StartTask({ taskId: 'task-1', where: 'workspace' }))
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-1'], where: 'workspace' }))
        .resolve(StartTasks, SuggestedTasksMessage.Started({ started: { 'task-1': 't-new' } }))
      assert.strictEqual(s.model.started['task-1'], 't-new')
      s.send(SuggestedTasksMessage.OpenThread({ threadId: 't-new' })).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't-new' } }))

      s.send(SuggestedTasksMessage.StartTask({ taskId: 'task-2', where: 'here' }))
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-2'], where: 'here' }))
        .resolve(StartTasks, SuggestedTasksMessage.Started({ started: { 'task-1': 't-new', 'task-2': threadId } }))
      assert.strictEqual(s.model.started['task-2'], threadId)

      const all = yield* Story.make(SuggestedTasksNoDeps, {})
      all.resolve(LoadCard, loaded())
      all
        .send(SuggestedTasksMessage.StartAll())
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-1', 'task-2'], where: 'workspace' }))
        .resolve(StartTasks, SuggestedTasksMessage.Started({ started: { 'task-1': 't-a', 'task-2': 't-b' } }))
      assert.deepStrictEqual(all.model.started, { 'task-1': 't-a', 'task-2': 't-b' })

      const picked = yield* Story.make(SuggestedTasksNoDeps, {})
      picked.resolve(LoadCard, loaded())
      picked
        .send(SuggestedTasksMessage.PickedOption({ taskId: 'task-1', value: 'workspace' }))
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-1'], where: 'workspace' }))
        .resolve(StartTasks, SuggestedTasksMessage.Started({ started: { 'task-1': 't-a' } }))
      picked
        .send(SuggestedTasksMessage.PickedOption({ taskId: 'task-2', value: 'copy' }))
        .expectHas(CopyPrompt.make({ taskId: 'task-2', text: 'Find why the test is red.' }))
        .resolve(CopyPrompt, SuggestedTasksMessage.Copied({ taskId: 'task-2', copied: true }))
      assert.strictEqual(picked.model.copied, 'task-2')
    }),
  )

  it.effect('an operation error shows its message and a Retry that runs the same command again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SuggestedTasksNoDeps, {})
      s.resolve(LoadCard, loaded())
        .send(SuggestedTasksMessage.StartTask({ taskId: 'task-1', where: 'workspace' }))
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-1'], where: 'workspace' }))
        .resolve(StartTasks, SuggestedTasksMessage.StartFailed({ message: 'The project has no repository.', taskIds: ['task-1'], where: 'workspace' }))
      assert.strictEqual(s.model.error, 'The project has no repository.')
      s.send(SuggestedTasksMessage.Retry())
        .expectHas(StartTasks.make({ threadId, messageId, taskIds: ['task-1'], where: 'workspace' }))
        .resolve(StartTasks, SuggestedTasksMessage.Started({ started: { 'task-1': 't-retried' } }))
      assert.strictEqual(s.model.error, '')
      assert.strictEqual(s.model.started['task-1'], 't-retried')
    }),
  )

  it.effect('a failed state read still draws the tasks, with the message and a Retry that reloads the card', () =>
    Effect.gen(function* () {
      const failed = yield* HtmlScene.make(SuggestedTasksNoDeps, {})
      failed
        .expectHas(LoadCard.make())
        .resolve(LoadCard, SuggestedTasksMessage.LoadFailed({ threadId, messageId, tasks: [...tasks], message: 'The database is busy.' }))
      failed.expect(Locator.attr('data-task')).toHaveCount(2)
      failed.expect(Locator.attr('data-part', 'task-error')).toHaveText('The database is busy.')
      failed.expect(Locator.attr('data-part', 'task-retry')).toHaveText('Retry')

      const s = yield* Story.make(SuggestedTasksNoDeps, {})
      s.resolve(LoadCard, SuggestedTasksMessage.LoadFailed({ threadId, messageId, tasks: [...tasks], message: 'The database is busy.' }))
      s.send(SuggestedTasksMessage.Retry())
        .expectHas(LoadCard.make())
        .resolve(LoadCard, loaded({ started: { 'task-1': 't-a' } }))
      assert.strictEqual(s.model.error, '')
      assert.strictEqual(s.model.started['task-1'], 't-a')
    }),
  )

  it.effect('the part decodes its tasks and ids, refusing unreadable data', () =>
    Effect.sync(() => {
      const decoded = tasksFromParams({ threadId, messageId, data: JSON.stringify({ tasks }) })
      assert.isTrue(Option.isSome(decoded))
      assert.deepStrictEqual(Option.getOrThrow(decoded), { threadId, messageId, tasks })
      assert.isTrue(Option.isNone(tasksFromParams({ threadId, messageId, data: 'not json' })))
      assert.isTrue(Option.isNone(tasksFromParams({ threadId, messageId, data: JSON.stringify({ tasks: [{ id: 'x' }] }) })))
    }),
  )
})
