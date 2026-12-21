import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage, ReplayMarker } from '@notrecode/threads/contracts'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { ThreadReplayEvent } from '@notrecode/threads/web/thread-replay'
import { openThread, Recording, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

const message = (seq: number, text = `#${String(seq)}`): ThreadMessage => ({
  id: `m${String(seq)}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text }],
  author: { id: 'alice', kind: 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${String(seq)}`,
  at: seq * 1000,
})

const marker = (id: string, seq: number): ReplayMarker => ({
  id,
  kind: 'turn',
  seq,
  at: seq * 1000,
  endAt: null,
  actor: 'alice',
  actorKind: 'human',
  label: id,
  files: [],
  failed: false,
  callId: null,
})

const replayOf = (model: ThreadViewModel, event: typeof ThreadReplayEvent.Type) => ThreadViewPart.update(model, ThreadViewMessage.Replay({ event }))

const names = (commands: ReadonlyArray<Command.Command<unknown, unknown>>) =>
  commands.map(command => (command._tag === 'Interrupt' ? 'Interrupt' : command.name))

const texts = (model: ThreadViewModel) => Recording.timeline(model).items.flatMap(item => (item._tag === 'User' ? [item.text] : []))

describe('thread view replay mode', () => {
  it('draws the transcript as it was at the playhead, and the live thread again once it closes', () => {
    const live = { ...openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined), messages: [message(1), message(2), message(3, 'live only')] }
    const opened = replayOf(live, ThreadReplayEvent.Opened({ at: 'two' }))
    assert.deepInclude(names(opened.commands), 'LoadReplay')
    const loaded = replayOf(
      opened.model,
      ThreadReplayEvent.Loaded({
        replay: { thread: 't1', markers: [marker('one', 1), marker('two', 2), marker('three', 3)], through: 3, truncated: false },
        messages: [message(1), message(2), message(3, 'live only')],
      }),
    )
    assert.deepStrictEqual(texts(loaded.model), ['#1', '#2'])
    assert.deepInclude(names(loaded.commands), 'WriteReplayUrl')
    const back = replayOf(loaded.model, ThreadReplayEvent.Scrubbed({ event: ScrubberEvents.Stepped({ by: -1 }) }))
    assert.deepStrictEqual(texts(back.model), ['#1'])
    const closed = replayOf(back.model, ThreadReplayEvent.Scrubbed({ event: ScrubberEvents.Closed() }))
    assert.isNull(closed.model.scrub)
    assert.deepStrictEqual(texts(closed.model), ['#1', '#2', 'live only'])
  })

  it('asks once for the names of the people a loaded replay names; agents and runs are named by agents.list', () => {
    const live = openThread(ThreadViewPart.init().model, 't1', 'Fix login', undefined)
    const opened = replayOf(live, ThreadReplayEvent.Opened({ at: '' }))
    const replay = {
      thread: 't1',
      markers: [marker('one', 1), { ...marker('two', 2), actor: 'agent:default', actorKind: 'agent' as const }, { ...marker('three', 3), actor: 'run:r1' }],
      through: 3,
      truncated: false,
    }
    const loaded = replayOf(opened.model, ThreadReplayEvent.Loaded({ replay, messages: [] }))
    const asked = loaded.commands.find(command => command._tag !== 'Interrupt' && command.name === 'ResolveNames')
    assert.deepStrictEqual(asked === undefined || asked._tag === 'Interrupt' ? undefined : asked.args, { ids: ['alice'] })
    const again = replayOf(loaded.model, ThreadReplayEvent.Loaded({ replay, messages: [] }))
    assert.notInclude(names(again.commands), 'ResolveNames')
  })
})
