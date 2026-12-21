import { type Command, Subscription } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { ComposerBar } from '@notrecode/threads/web/composer-bar'
import { openThread, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * Multiplayer M9 on the thread view's Model: the shared composer sends one message per draft revision (`drafts.claim`),
 * the seat names the agent it queues for while anyone's turn runs, and a steer right after another person's send or edit
 * asks inline first (D18: what changed since you last sent, not a timer).
 */

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const send = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message)

const decode = Schema.decodeUnknownSync(ThreadViewMessage)

/** Sam's page on thread t1, its composer bound to the shared draft `d1` at revision 7. */
const shared = (): ThreadViewModel => {
  const opened = openThread(ThreadViewPart.init().model, 't1', 'Pairing', undefined)
  const known = send(
    opened,
    ThreadViewMessage.ReceivedContext({ me: 'sam', agentId: 'builder', model: 'scripted/default', agents: { builder: 'Builder' }, profiles: [] }),
  ).model
  return send(known, ThreadViewMessage.SharedRevision({ draftId: 'd1', seq: 7 })).model
}

const fromLee = (seq: number, at: number): ThreadMessage => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text: 'run the tests too' }],
  author: { id: 'lee', kind: 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at,
})

const arrived = (message: ThreadMessage) => decode({ _tag: 'ReceivedMessages', event: { _tag: 'Delta', message, cursor: message.seq } })

describe('one send per shared draft revision', () => {
  it('claims the revision it sends on every path, and claims nothing for a local composer', () => {
    const model = { ...shared(), draft: 'ship it ' }
    const sent = send(model, ThreadViewMessage.Submitted({}))
    assert.strictEqual(sent.commands[0]?.name, 'SendMessage')
    assert.deepInclude(argsOf(sent.commands[0]), { claim: { draftId: 'd1', seq: 7, text: 'ship it' } })

    const running = { ...model, busy: true, runId: 'run-1' }
    const queued = send(running, ThreadViewMessage.SubmittedQueue())
    assert.strictEqual(queued.commands[0]?.name, 'QueueTurn')
    assert.deepInclude(argsOf(queued.commands[0]), { claim: { draftId: 'd1', seq: 7, text: 'ship it' } })
    const now = send(running, ThreadViewMessage.SubmittedNow())
    assert.deepInclude(argsOf(now.commands[0]), { claim: { draftId: 'd1', seq: 7, text: 'ship it' } })

    const local = { ...openThread(ThreadViewPart.init().model, 't1', 'Solo', undefined), draft: 'ship it' }
    assert.notProperty(argsOf(send(local, ThreadViewMessage.Submitted({})).commands[0]), 'claim')
  })

  it('a revision another page sent first sends nothing here and says who sent it', () => {
    const pressed = send({ ...shared(), draft: 'ship it' }, ThreadViewMessage.Submitted({})).model
    assert.isTrue(pressed.busy)
    const lost = send(pressed, ThreadViewMessage.SentByOther({ participant: 'lee', at: 1_000 })).model
    assert.deepStrictEqual(lost.sentBy, { participant: 'lee', at: 1_000 })
    assert.isFalse(lost.busy, 'no run of this page starts; the winner’s run arrives on the thread’s events')
    assert.strictEqual(lost.draft, '')
    // The next draft starts over: the line goes with the next keystroke.
    assert.isNull(send(lost, ThreadViewMessage.UpdatedDraft({ value: 'n' })).model.sentBy)
  })
})

describe('Queue for the agent while anyone’s turn runs', () => {
  it('follows a turn another person started, so the seat queues for the agent instead of starting a second run', () => {
    const model = { ...shared(), draft: 'and the docs' }
    const step = send(model, decode({ _tag: 'ReceivedAgentEvent', event: { _tag: 'StepStarted', runId: 'run-9', threadId: 't1', step: 1 } }))
    assert.isTrue(step.model.busy)
    assert.strictEqual(step.model.runId, 'run-9')
    assert.deepStrictEqual(step.out, { _tag: 'StartedRun', runId: 'run-9' }, 'the panel follows the run to its end')
    assert.strictEqual(ComposerBar.queueLabel(step.model), 'Queue for Builder (Enter)')
    assert.strictEqual(ComposerBar.queueLabel({ ...step.model, busyEnter: 'steer' }), 'Queue for Builder (Alt+Enter)')
    // An agent with no name in the directory reads as its id.
    assert.strictEqual(ComposerBar.queueLabel({ ...step.model, agentNames: {} }), 'Queue for builder (Enter)')
  })

  it('a guest’s page, which may not list the agents, queues for the thread’s own agent by name and names none on send', () => {
    const opened = openThread(ThreadViewPart.init().model, 't1', 'Pairing', undefined)
    const guest = send(opened, ThreadViewMessage.ReceivedContext({ me: 'guest:i1:1', agentId: '', model: '', agents: {}, profiles: [] })).model
    const busy = { ...guest, busy: true, runId: 'run-9', draft: 'and the docs' }
    assert.strictEqual(ComposerBar.queueLabel(busy), 'Queue for the agent (Enter)', 'never "default"')
    const elsewhere = send(busy, ThreadViewMessage.ReceivedThreadAgent({ thread: 't2', id: 'finch', name: 'Finch' })).model
    assert.strictEqual(ComposerBar.queueLabel(elsewhere), 'Queue for the agent (Enter)', 'another thread’s answer draws nothing')
    const named = send(busy, ThreadViewMessage.ReceivedThreadAgent({ thread: 't1', id: 'builder', name: 'Builder' })).model
    assert.strictEqual(ComposerBar.queueLabel(named), 'Queue for Builder (Enter)')
    const idle = { ...named, busy: false, runId: '' }
    const sent = send(idle, ThreadViewMessage.Submitted({}))
    assert.deepInclude(argsOf(sent.commands[0]), { agentId: '' }, 'the server runs the thread’s own agent')
  })
})

describe('the inline steer guard', () => {
  const running = (): ThreadViewModel => ({ ...shared(), busy: true, runId: 'run-1', draft: 'use pnpm' })

  it('asks before steering right after another person sent, and steers or queues on the answer', () => {
    const after = send(running(), arrived(fromLee(4, 5_000))).model
    const held = send(after, ThreadViewMessage.Submitted({}))
    assert.strictEqual(held.commands[0]?.name, 'RaiseGuard', 'no steer leaves before the person answers')
    assert.strictEqual(held.model.draft, 'use pnpm', 'the draft waits for the answer')
    const asked = send(held.model, ThreadViewMessage.RaisedGuard({ now: 11_000 })).model
    assert.deepStrictEqual(asked.guard, { participant: 'lee', kind: 'sent', at: 5_000, now: 11_000, mode: 'next-step' })

    const anyway = send(asked, ThreadViewMessage.Submitted({ anyway: true }))
    assert.strictEqual(anyway.commands[0]?.name, 'SteerTurn')
    assert.isNull(anyway.model.guard)
    assert.isNull(anyway.model.others, 'answered: the next steer goes straight through')

    const queued = send(asked, ThreadViewMessage.SubmittedQueue())
    assert.strictEqual(queued.commands[0]?.name, 'QueueTurn')
    assert.isNull(queued.model.guard)
  })

  it('asks after another person’s edit of the shared draft, and the interrupting send asks too', () => {
    const edited = send(running(), ThreadViewMessage.EditedByOther({ participant: 'lee', at: 8_000 })).model
    const held = send(edited, ThreadViewMessage.SubmittedNow())
    assert.strictEqual(held.commands[0]?.name, 'RaiseGuard')
    const asked = send(held.model, ThreadViewMessage.RaisedGuard({ now: 9_000 })).model
    assert.deepInclude(asked.guard, { kind: 'edited', mode: 'now' })
    const anyway = send(asked, ThreadViewMessage.Submitted({ anyway: true }))
    assert.deepInclude(argsOf(anyway.commands[0]), { mode: 'now' }, 'Steer anyway sends the way the person first asked')
  })

  it('never asks for one’s own messages, a snapshot, a local composer, or after one’s own send', () => {
    const own = send(running(), arrived({ ...fromLee(4, 5_000), author: { id: 'sam', kind: 'human', installation: null } })).model
    assert.strictEqual(send(own, ThreadViewMessage.Submitted({})).commands[0]?.name, 'SteerTurn')
    const agent = send(running(), arrived({ ...fromLee(4, 5_000), author: { id: 'agent:builder', kind: 'agent', installation: null } })).model
    assert.strictEqual(send(agent, ThreadViewMessage.Submitted({})).commands[0]?.name, 'SteerTurn')
    const snapshot = send(running(), decode({ _tag: 'ReceivedMessages', event: { _tag: 'Snapshot', thread: 't1', messages: [fromLee(4, 5_000)], cursor: 4 } }))
    assert.strictEqual(send(snapshot.model, ThreadViewMessage.Submitted({})).commands[0]?.name, 'SteerTurn')
    const local = send(running(), ThreadViewMessage.SharedRevision({ draftId: '', seq: 0 })).model
    assert.strictEqual(send(send(local, arrived(fromLee(4, 5_000))).model, ThreadViewMessage.Submitted({})).commands[0]?.name, 'SteerTurn')
    // After one's own queued send is saved (the draft clears only then), the next send steers without asking.
    const queued = send(send(running(), arrived(fromLee(4, 5_000))).model, ThreadViewMessage.SubmittedQueue()).model
    const answered = send(queued, ThreadViewMessage.QueuedMessage({})).model
    assert.strictEqual(send({ ...answered, draft: 'again' }, ThreadViewMessage.Submitted({})).commands[0]?.name, 'SteerTurn')
  })
})

// M44: the timeline's author faces follow a new picture with no reload. The view reads its authors' profiles once;
// it then follows `ProfilePictures.changes` for the people among them (an agent's face is its own tile), and each change
// reads those profiles again, so a new hash loads its picture and a removed picture leaves the initials.
describe('author faces follow a changed picture', () => {
  const lee = (hash: string | null) => ({
    participant: 'lee',
    name: 'Lee',
    kind: 'human' as const,
    initials: 'LE',
    color: 'cobalt' as const,
    avatar: hash === null ? null : { hash },
  })
  const builder = { participant: 'builder', name: 'Builder', kind: 'agent' as const, initials: 'BU', color: 'ink' as const, avatar: null }

  it('follows the people it names, reads their profiles again on a change, and loads the new picture', () => {
    const named = send(shared(), ThreadViewMessage.ReceivedNames({ profiles: [lee('pic-1'), builder] })).model
    const keys = ThreadViewPart.subscriptions(named, message => message).map(each => each.key)
    assert.include(keys, Subscription.keyOf('faces', 'lee'), 'only the people: an agent wears its own tile')

    const changed = send(named, ThreadViewMessage.ProfilesChanged())
    assert.strictEqual(changed.commands[0]?.name, 'ResolveNames')
    assert.deepStrictEqual(argsOf(changed.commands[0]), { ids: ['lee'] })

    const renamed = send(changed.model, ThreadViewMessage.ReceivedNames({ profiles: [lee('pic-2')] }))
    assert.deepStrictEqual(renamed.model.names['lee']?.avatar, { hash: 'pic-2' })
    assert.deepStrictEqual(
      renamed.commands.map(each => [each.name, argsOf(each)]),
      [['LoadPicture', { hash: 'pic-2' }]],
    )
    const removed = send(renamed.model, ThreadViewMessage.ReceivedNames({ profiles: [lee(null)] })).model
    assert.isNull(removed.names['lee']?.avatar ?? null, 'a removed picture leaves the initials')
  })

  it('follows nobody when only agents speak, and in a replay', () => {
    const agents = send(shared(), ThreadViewMessage.ReceivedNames({ profiles: [builder] })).model
    const faces = (model: ThreadViewModel) =>
      ThreadViewPart.subscriptions(model, message => message).filter(each => each.key.startsWith(`${Subscription.keyOf('faces')}:`))
    assert.deepStrictEqual(faces(agents), [])
    const replay = { ...send(shared(), ThreadViewMessage.ReceivedNames({ profiles: [lee('pic-1')] })).model, replay: true }
    assert.deepStrictEqual(faces(replay), [])
    assert.deepStrictEqual(send(replay, ThreadViewMessage.ProfilesChanged()).commands, [])
  })
})
