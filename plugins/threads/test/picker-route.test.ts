// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { newThreadRouteKey } from '@notrecode/threads/web/new-thread-route'

/**
 * The composer's model seat keeps its pick in the panel that drew it (4c-seams): an existing thread's route is written by
 * the picker itself (`models.route.set`) and a new thread takes the pick with its first message, so the panel shows it from
 * the seat's own report (`picker.applied`) and the shell names no picker command. The pick also becomes what this browser's
 * new threads start on (owner, 2026-12-13), kept here rather than in the shell.
 */

const pick = {
  agent: 'claude-code',
  model: 'claude-code/opus',
  account: 'claude-work',
  accountName: 'Claude Work',
  effort: 'high',
  pickedBy: 'person' as const,
}
/** The same choice, with an account that came along: nobody picked it. */
const { pickedBy: _nobody, ...unpicked } = pick
const noPick = { agent: '', model: '', account: '', accountName: '', effort: '' }

const threadView = (threadId: string, title = 'Fix the watcher'): ThreadViewModel => openThread(ThreadViewPart.init().model, threadId, title, undefined)

const send = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message)

describe('the model seat keeps its pick in the panel', () => {
  it('a pick runs the thread on the runtime, model, account and effort it named', () => {
    const picked = send(threadView('t1'), ThreadViewMessage.RoutePicked(pick)).model
    assert.deepStrictEqual(picked.agent, { id: 'claude-code', model: 'claude-code/opus' })
    assert.isTrue(picked.agentPicked)
    assert.deepStrictEqual(picked.route, { model: 'claude-code/opus', account: 'claude-work', effort: 'high', pickedBy: 'person' })
    assert.strictEqual(picked.accountName, 'Claude Work')
    assert.strictEqual(picked.effort, 'high')
  })

  it('an account that came along with a new model or effort is not the person’s, here and in the next new thread', () => {
    globalThis.localStorage.removeItem(newThreadRouteKey)
    const changed = send(threadView('t1'), ThreadViewMessage.RoutePicked(unpicked))
    const { pickedBy: _person, ...route } = send(threadView('t1'), ThreadViewMessage.RoutePicked(pick)).model.route ?? { pickedBy: 'person' }
    assert.deepStrictEqual(changed.model.route, route)
    const kept = changed.commands.find(command => command.name === 'RememberNewThreadRoute')
    assert.deepStrictEqual(kept !== undefined && 'args' in kept ? kept.args : undefined, { route: unpicked })
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(unpicked))
    assert.deepStrictEqual(threadView('').route, route, 'read back as the page opens')
    assert.deepStrictEqual(send(threadView(''), ThreadViewMessage.RememberedRoute({ route: unpicked })).model.route, route)
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('a picked account stays picked beside a new effort, and a new account nobody named does not take that over', () => {
    const picked = send(threadView('t1'), ThreadViewMessage.RoutePicked(pick)).model
    const effort = send(picked, ThreadViewMessage.RoutePicked({ ...unpicked, effort: 'low' }))
    assert.deepStrictEqual(effort.model.route, { model: 'claude-code/opus', account: 'claude-work', effort: 'low', pickedBy: 'person' })
    const kept = effort.commands.find(command => command.name === 'RememberNewThreadRoute')
    assert.deepStrictEqual(kept !== undefined && 'args' in kept ? kept.args : undefined, { route: { ...pick, effort: 'low' } })
    const other = send(picked, ThreadViewMessage.RoutePicked({ ...unpicked, account: 'claude-other' })).model
    assert.deepStrictEqual(other.route, { model: 'claude-code/opus', account: 'claude-other', effort: 'high' })
  })

  it('a send says the model was picked only when it was picked here, not remembered, and not for its effort alone', () => {
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(pick))
    const said = (model: ThreadViewModel) => {
      const [command] = send({ ...model, threadId: 't1', agentFrom: 'run', draft: 'Say hi' }, { _tag: 'Submitted' }).commands
      assert.strictEqual(command?.name, 'SendMessage')
      return command !== undefined && 'args' in command ? Object.hasOwn(Object(command.args), 'modelPicked') : undefined
    }
    const fresh = threadView('')
    assert.isFalse(said(fresh), 'the model this browser remembered')
    const effort = send(fresh, ThreadViewMessage.RoutePicked({ ...pick, effort: 'low' })).model
    assert.isFalse(said(effort), 'another effort for the remembered model')
    const chosen = send(fresh, ThreadViewMessage.RoutePicked({ ...pick, modelPicked: true }))
    assert.isTrue(said(chosen.model), 'the same model, picked here')
    const kept = chosen.commands.find(command => command.name === 'RememberNewThreadRoute')
    assert.deepStrictEqual(kept !== undefined && 'args' in kept ? kept.args : undefined, { route: pick }, 'the next new thread does not inherit it')
    assert.isTrue(said(send(chosen.model, ThreadViewMessage.RoutePicked({ ...pick, effort: 'low' })).model), 'its effort changed afterwards')
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('an effort the agent loop does not take sends none, as before', () => {
    const picked = send(threadView('t1'), ThreadViewMessage.RoutePicked({ ...pick, effort: '' })).model
    assert.isNull(picked.route?.effort)
    assert.strictEqual(picked.effort, '')
  })

  it('a pick in a new thread stays on the draft and is kept for this browser’s next new thread', () => {
    globalThis.localStorage.removeItem(newThreadRouteKey)
    const picked = send(threadView(''), ThreadViewMessage.RoutePicked(pick))
    assert.strictEqual(picked.model.threadId, '', 'the draft is still no thread')
    assert.strictEqual(picked.model.route?.model, 'claude-code/opus', 'the draft starts on the pick')
    // The write is the panel's own command: `new-thread-route.ts` stores it and publishes `composerSeat.newThread`, which a
    // plugin reading it (a backlog item's Start agent) starts on.
    const kept = picked.commands.find(command => command.name === 'RememberNewThreadRoute')
    assert.deepStrictEqual(kept !== undefined && 'args' in kept ? kept.args : undefined, { route: pick })
    assert.strictEqual(picked.commands.length, 1, 'one write, and nothing tells the shell')
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(pick))
    // The next New thread page reads it back at open (`rememberedRoute`), with no command telling it.
    const next = threadView('')
    assert.strictEqual(next.route?.model, 'claude-code/opus')
    assert.deepStrictEqual(next.agent, { id: 'claude-code', model: 'claude-code/opus' })
    assert.isTrue(next.agentPicked, 'the installation’s route gives way to the pick')
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('Use for new threads takes the kept pick back, so the next New thread page starts where the installation says', () => {
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(pick))
    const open = threadView('t1')
    const forgot = send(open, ThreadViewMessage.ForgotNewThreadRoute())
    const cleared = forgot.commands.find(command => command.name === 'RememberNewThreadRoute')
    assert.deepStrictEqual(cleared !== undefined && 'args' in cleared ? cleared.args : undefined, { route: null }, 'the pick is forgotten')
    assert.strictEqual(forgot.commands.length, 1, 'one write, and nothing tells the shell')
    assert.isNull(forgot.model.route, 'an open thread keeps its own route, which the button never touched')
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('an existing thread reads its own route: the browser’s kept pick never replaces it', () => {
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(pick))
    const shown = threadView('t1')
    assert.isNull(shown.route, 'the thread reads its own route (`models.route.get` on a change)')
    assert.isFalse(shown.agentPicked)
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('the seat’s published route reaches a new thread as it mounts, and never a thread that exists or was picked', () => {
    const empty = send(threadView(''), ThreadViewMessage.RememberedRoute({ route: noPick })).model
    assert.isNull(empty.route, 'an empty route says nothing')
    const adopted = send(threadView(''), ThreadViewMessage.RememberedRoute({ route: pick })).model
    assert.strictEqual(adopted.route?.model, 'claude-code/opus')
    const existing = send(threadView('t1'), ThreadViewMessage.RememberedRoute({ route: pick })).model
    assert.isNull(existing.route, 'an open thread reads its own route')
    const alreadyPicked = send(
      send(threadView(''), ThreadViewMessage.RoutePicked({ ...pick, model: 'scripted/alt' })).model,
      ThreadViewMessage.RememberedRoute({ route: pick }),
    ).model
    assert.strictEqual(alreadyPicked.route?.model, 'scripted/alt', 'a pick here wins over the remembered one')
  })
})

describe('the composer’s agent select keeps the role in the panel', () => {
  it('picking a profile stores it on the thread; picking the thread’s own default clears it', () => {
    const context = send(
      threadView('t1'),
      ThreadViewMessage.ReceivedContext({ me: 'u', agentId: 'notrecode', model: '', agents: {}, profiles: ['notrecode', 'reviewer'] }),
    ).model
    const picked = send(context, ThreadViewMessage.PickedAgent({ agent: 'reviewer' }))
    assert.strictEqual(picked.model.role, 'reviewer')
    const kept = picked.commands.find(command => command.name === 'KeepThreadAgent')
    assert.deepStrictEqual(kept !== undefined && 'args' in kept ? kept.args : undefined, { thread: 't1', agent: 'reviewer' })
    const back = send(picked.model, ThreadViewMessage.PickedAgent({ agent: 'notrecode' }))
    assert.strictEqual(back.model.role, '', 'the default profile is no role of its own')
    assert.deepStrictEqual(
      back.commands.find(command => command.name === 'KeepThreadAgent'),
      back.commands[0],
    )
    assert.deepStrictEqual(
      back.commands.map(command => command.name),
      ['KeepThreadAgent'],
      'one write: the role, not the model route',
    )
    assert.strictEqual(ThreadViewPart.roleOf(back.model), '', 'one check, read once: the thread runs the default profile')
  })

  it('a new thread drafts the role for the thread its first message makes, and a default pick drafts nothing', () => {
    const context = send(
      threadView(''),
      ThreadViewMessage.ReceivedContext({ me: 'u', agentId: 'notrecode', model: '', agents: {}, profiles: ['notrecode', 'reviewer'] }),
    ).model
    const drafted = send(context, ThreadViewMessage.PickedAgent({ agent: 'reviewer' }))
    assert.strictEqual(drafted.model.drafted['agent-loop.agent'], 'reviewer')
    assert.deepStrictEqual(drafted.commands, [], 'a thread that does not exist yet writes nothing')
    const cleared = send(drafted.model, ThreadViewMessage.PickedAgent({ agent: 'notrecode' }))
    assert.isUndefined(cleared.model.drafted['agent-loop.agent'])
  })

  it('a stored role that is the default profile or a CLI runtime reads as no role', () => {
    const context = send(
      threadView('t1'),
      ThreadViewMessage.ReceivedContext({ me: 'u', agentId: 'notrecode', model: '', agents: {}, profiles: ['notrecode', 'reviewer'] }),
    ).model
    const reviewer = send(context, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'reviewer', name: 'Reviewer' })).model
    assert.strictEqual(ThreadViewPart.roleOf(reviewer), 'reviewer')
    const fallback = send(context, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'notrecode', name: 'Default' })).model
    assert.strictEqual(ThreadViewPart.roleOf(fallback), '', 'the installation default is no role')
    const runtime = send(context, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'claude-code', name: '' })).model
    assert.strictEqual(ThreadViewPart.roleOf(runtime), '', 'a CLI runtime is no agent profile')
  })
})
