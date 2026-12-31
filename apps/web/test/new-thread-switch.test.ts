// @vitest-environment happy-dom
import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import { openThread, ThreadViewMessage, ThreadViewPart, type ThreadViewModel } from '@notrecode/threads/web/thread-view-part'

/**
 * Starting a thread in a new workspace switches to the thread at once: the client creates the thread without waiting
 * for `jj workspace add` and its setup, then `SendMessage` makes the workspace before the first turn runs. A workspace
 * that cannot be made shows its error in the thread, keeps the draft and is retried with the same workspace.
 */

/** What a Command was issued with; an `Interrupt` carries none. */
const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const setup = { project: '/p', base: 'release' } as const

const page = (): ThreadViewModel => ({
  ...openThread(ThreadViewPart.init().model, '', '', undefined, '/p'),
  draft: 'Work',
  start: { mode: 'workspace', base: 'release', host: '', vcs: 'git' },
})

describe('a new thread in a new workspace switches before the workspace exists', () => {
  it('creates the thread at once, makes the workspace before the first turn, and retries after a failure', () => {
    // (a) The first send only creates the thread: no workspace work waits before the switch. It also lands on the message
    // it will carry (`afterPress`), which moves nothing on a thread that has no rows yet.
    const submitted = ThreadViewPart.update(page(), ThreadViewMessage.Submitted({}))
    assert.deepStrictEqual(
      submitted.commands.map(command => command.name),
      ['CreateThread', 'LandOnNewest'],
    )
    assert.deepStrictEqual(argsOf(submitted.commands[0]), {
      text: 'Work',
      title: 'Work',
      project: '/p',
      listFolder: '',
      start: { mode: 'workspace', base: 'release', host: '', vcs: 'git' },
      settings: {},
      correlationId: submitted.model.ownSend?.key,
      textOnly: true,
    })

    // (b) The created thread switches at once and sends its message with the workspace to make first.
    const created = ThreadViewPart.update(
      submitted.model,
      ThreadViewMessage.CreatedThread({ threadId: 't1', title: 'Work', text: 'Work', correlationId: '', posted: false, setup }),
    )
    assert.deepStrictEqual(created.out, { _tag: 'ThreadCreated', threadId: 't1' })
    assert.deepStrictEqual(
      created.commands.map(command => command.name),
      ['SendMessage'],
    )
    assert.deepInclude(argsOf(created.commands[0]), { workspace: { project: '/p', base: 'release' } })
    assert.strictEqual(created.model.ownSend?.text, 'Work')

    // (c) A failed workspace shows its error in the thread, puts the draft back, keeps the workspace, and sends again.
    const failed = ThreadViewPart.update(created.model, ThreadViewMessage.SendFailed({ message: 'jj failed', tag: '', posted: false }))
    assert.strictEqual(failed.model.threadId, 't1')
    assert.strictEqual(failed.model.error, 'jj failed')
    assert.strictEqual(failed.model.draft, 'Work')
    assert.deepStrictEqual(failed.model.setup, { project: '/p', base: 'release' })
    const retried = ThreadViewPart.update(failed.model, ThreadViewMessage.Submitted({}))
    // The press sends again, and lands on the message it will carry (`afterPress`).
    assert.deepStrictEqual(
      retried.commands.map(command => command.name),
      ['SendMessage', 'LandOnNewest'],
    )
    assert.deepInclude(argsOf(retried.commands[0]), { workspace: { project: '/p', base: 'release' } })

    // (d) Once the turn starts, the workspace is made: a later message starts none.
    const started = ThreadViewPart.update(created.model, ThreadViewMessage.StartedRun({ runId: 'r1' }))
    assert.isNull(started.model.setup)
    const warmed = ThreadViewPart.update({ ...created.model, runId: 'r1' }, ThreadViewMessage.StartedRun({ runId: 'r1' }))
    assert.isNull(warmed.model.setup)

    // (e) The settings the composer drafted travel with the message that creates the workspace.
    const drafted = ThreadViewPart.update(page(), ThreadViewMessage.DraftedSetting({ key: 'agent-presets.preset', value: 'x' })).model
    const waiting = ThreadViewPart.update(drafted, ThreadViewMessage.Submitted({}))
    const withSetting = ThreadViewPart.update(
      waiting.model,
      ThreadViewMessage.CreatedThread({ threadId: 't2', title: 'Work', text: 'Work', correlationId: '', posted: false, setup }),
    )
    assert.deepInclude(argsOf(withSetting.commands[0]), { settings: { 'agent-presets.preset': 'x' } })
  })
})
