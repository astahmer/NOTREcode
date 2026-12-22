// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { type ShellModel, ShellMessage } from '../src/web/shell/shell-model.ts'
import { showThread, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { bootModel, shellUpdate } from './fixtures/shell-root.ts'

/**
 * Owner (d22#1099): "im fine with roles in the select that defaults to 'Agent' on the right of the '+' of the chat
 * composer … but these shouldnt be part of the model picker". The composer's agent select and the model picker are two
 * choices a thread keeps side by side: picking one never undoes the other, and the role is stored on the thread
 * (`agent-loop.defaultAgent` at thread scope) so a reload keeps it.
 */

const update = shellUpdate()

/** The shell with one tab on `threadId` (`''`: the New thread page), its context read as the shell reads it on open. */
const page = (threadId: string): ShellModel => {
  const shell = bootModel()
  const panel = showThread(ThreadPanelPart.init().model, { threadId, title: 'Fix the watcher', choice: undefined, runId: '' })
  // The shell reads the thread's context before anyone picks: the agent id it names is the default profile, the `''` role.
  const withContext = {
    ...panel,
    threadView: ThreadViewPart.update(
      panel.threadView,
      ThreadViewMessage.ReceivedContext({ me: 'u', agentId: 'notrecode', model: '', agents: {}, profiles: ['notrecode', 'reviewer'] }),
    ).model,
  }
  return { ...shell, currentPanel: 'p1', threads: { p1: withContext } }
}

const view = (model: ShellModel) => {
  const tab = model.threads.p1
  if (tab === undefined) throw new Error('the thread tab is gone')
  return tab.threadView
}

/** A Command's arguments as JSON (an `Interrupt` has none). */
const argsOf = (command: { readonly name: string } | undefined): string => (command !== undefined && 'args' in command ? JSON.stringify(command.args) : '')

const pickRole = (model: ShellModel, role: string) => update.update(model, ShellMessage.PickerAgent({ agent: role }))
/** The models picker kept Claude Code's Opus for the thread, as the seat reports it (`picker.applied`, the panel keeps it). */
const pickOpus = (model: ShellModel) =>
  update.update(
    model,
    ShellMessage.GotThreadsMessage({
      key: 'p1',
      message: {
        _tag: 'GotThreadViewMessage',
        message: ThreadViewMessage.RoutePicked({ agent: 'claude-code', model: 'claude-code/opus', account: '', accountName: '', effort: '' }),
      },
    }),
  )

describe("the composer's agent select beside the model picker", () => {
  it('a model pick keeps the role, and a role pick keeps the model', () => {
    const routed = pickOpus(page('t1')).model
    const roled = pickRole(routed, 'reviewer').model
    assert.strictEqual(view(roled).role, 'reviewer')
    assert.strictEqual(view(roled).route?.model, 'claude-code/opus')
    const repicked = pickOpus(roled).model
    assert.strictEqual(view(repicked).role, 'reviewer')
    assert.strictEqual(view(repicked).route?.model, 'claude-code/opus')
  })

  it('an open thread stores its role, and picking the default profile clears it', () => {
    const picked = pickRole(page('t1'), 'reviewer')
    const kept = picked.commands.find(command => command.name === 'KeepThreadAgent')
    assert.strictEqual(argsOf(kept), JSON.stringify({ thread: 't1', agent: 'reviewer' }))
    assert.deepStrictEqual(
      picked.commands.map(command => command.name),
      ['KeepThreadAgent'],
      'a role pick leaves the model route alone',
    )
    const back = pickRole(picked.model, 'notrecode')
    assert.strictEqual(view(back.model).role, '')
    assert.strictEqual(argsOf(back.commands.find(command => command.name === 'KeepThreadAgent')), JSON.stringify({ thread: 't1', agent: '' }))
  })

  it('a new thread drafts its role, written on the thread its first message makes', () => {
    const picked = pickRole(page(''), 'reviewer').model
    assert.strictEqual(view(picked).drafted['agent-loop.agent'], 'reviewer')
    assert.isUndefined(view(pickRole(picked, 'notrecode').model).drafted['agent-loop.agent'])
  })

  it('a send names the role and keeps the picked model route', () => {
    const ready = { ...view(pickRole(pickOpus(page('t1')).model, 'reviewer').model), draft: 'review this' }
    const sent = ThreadViewPart.update(ready, ThreadViewMessage.Submitted({}))
    const send = sent.commands.find(command => command.name === 'SendMessage')
    const args = argsOf(send)
    assert.include(args, '"agentId":"reviewer"')
    assert.include(args, '"model":"claude-code/opus"')
  })

  it("a reload takes the thread's stored role from agents.ofThread, never a CLI runtime's id", () => {
    const opened = view(page('t1'))
    const context = ThreadViewPart.update(
      opened,
      ThreadViewMessage.ReceivedContext({ me: 'u', agentId: 'notrecode', model: '', agents: {}, profiles: ['notrecode', 'reviewer'] }),
    ).model
    const stored = ThreadViewPart.update(context, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'reviewer', name: 'Reviewer' })).model
    assert.strictEqual(ThreadViewPart.roleOf(stored), 'reviewer')
    const cli = ThreadViewPart.update(context, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'claude-code', name: '' })).model
    assert.strictEqual(ThreadViewPart.roleOf(cli), '')
  })
})

/**
 * Multiplayer M54 (VISION §6 item 33): in a thread another installation hosts, `@` offers that installation's agents by
 * identity (`<handle>@<did>`). A message written to one names it as the agent to run, with no model of this installation:
 * it runs on its own installation, with that installation's model, so a picked route here never travels with it.
 */
describe("a message written to another installation's agent", () => {
  const did = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'

  it('names the agent by its identity, with no model and no route of this installation', () => {
    const ready = { ...view(pickOpus(page('t1')).model), draft: `@agent:scout@${did} find the config` }
    const sent = ThreadViewPart.update(ready, ThreadViewMessage.Submitted({}))
    const args = argsOf(sent.commands.find(command => command.name === 'SendMessage'))
    assert.include(args, `"agentId":"scout@${did}"`)
    assert.include(args, '"model":""')
    assert.include(args, '"route":null')
  })

  it('a mention of an agent of this installation keeps the role and the picked route', () => {
    const ready = { ...view(pickRole(pickOpus(page('t1')).model, 'reviewer').model), draft: '@agent:scout look' }
    const args = argsOf(ThreadViewPart.update(ready, ThreadViewMessage.Submitted({})).commands.find(command => command.name === 'SendMessage'))
    assert.include(args, '"agentId":"reviewer"')
    assert.include(args, '"model":"claude-code/opus"')
  })
})
