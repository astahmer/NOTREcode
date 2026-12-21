import { assert, describe, it } from '@effect/vitest'
import type { Message, ReplayMarker, ThreadReplay } from '@notrecode/threads/contracts'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { ThreadReplayEvent, ThreadReplays, type ThreadReplayState } from '@notrecode/threads/web/thread-replay'

const marker = (id: string, seq: number, fields: Partial<ReplayMarker> = {}): ReplayMarker => ({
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
  ...fields,
})

const message = (seq: number): Message => ({
  id: `m${String(seq)}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text: `message ${String(seq)}` }],
  author: { id: 'alice', kind: 'human', installation: null },
  onBehalfOf: null,
  correlationId: `c${String(seq)}`,
  at: seq * 1000,
})

const replay: ThreadReplay = {
  thread: 't1',
  markers: [marker('ask', 1), marker('edit', 2, { kind: 'edit', actor: 'claude', actorKind: 'agent', callId: 'call-1', files: ['a.ts'] }), marker('done', 3)],
  through: 3,
  truncated: false,
}

const ready = (at: string): ThreadReplayState => {
  const opened = ThreadReplays.step(null, ThreadReplayEvent.Opened({ at }))
  const loaded = ThreadReplays.step(opened.state, ThreadReplayEvent.Loaded({ replay, messages: [message(1), message(2), message(3)] }))
  if (loaded.state === null) throw new Error('the replay closed while loading')
  return loaded.state
}

const scrub = (state: ThreadReplayState, event: typeof ScrubberEvents.Type) => ThreadReplays.step(state, ThreadReplayEvent.Scrubbed({ event }))

describe('ThreadReplays', () => {
  it('opens on the marker a link names, or the end when it names none it can show', () => {
    const opened = ThreadReplays.step(null, ThreadReplayEvent.Opened({ at: 'ask' }))
    assert.deepStrictEqual(opened.effects, [{ _tag: 'Load', at: 'ask' }])
    assert.strictEqual(ready('ask').at, 'ask')
    assert.strictEqual(ready('gone').at, 'done')
    assert.deepStrictEqual(
      ThreadReplays.transcript(ready('ask')).map(each => each.seq),
      [1],
      'nothing posted after the playhead is drawn',
    )
  })

  it('a seek writes the playhead to the URL, and an edit opens its tool row', () => {
    const moved = scrub(ready('ask'), ScrubberEvents.Sought({ at: 'edit' }))
    assert.strictEqual(moved.state?.at, 'edit')
    assert.deepStrictEqual(moved.effects, [
      { _tag: 'Url', at: 'edit' },
      { _tag: 'Reveal', callId: 'call-1' },
    ])
    assert.deepStrictEqual(ThreadReplays.step(ready('ask'), ThreadReplayEvent.Opened({ at: 'done' })).state?.at, 'done', 'a URL change seeks an open replay')
    const closed = scrub(ready('ask'), ScrubberEvents.Closed())
    assert.isNull(closed.state)
    assert.deepStrictEqual(closed.effects, [{ _tag: 'Url', at: null }])
  })

  it('reads the page that holds a playhead outside the loaded messages', () => {
    const state = { ...ready('done'), messages: [message(3)] }
    assert.deepStrictEqual(scrub(state, ScrubberEvents.Sought({ at: 'ask' })).effects, [
      { _tag: 'Url', at: 'ask' },
      { _tag: 'Page', seq: 1 },
    ])
  })

  it('plays marker to marker and stops at the end', () => {
    const playing = scrub(ready('edit'), ScrubberEvents.Played({ playing: true })).state
    const ticked = ThreadReplays.step(playing, ThreadReplayEvent.Ticked())
    assert.strictEqual(ticked.state?.at, 'done')
    assert.isTrue(ticked.state?.playing)
    assert.isFalse(ThreadReplays.step(ticked.state, ThreadReplayEvent.Ticked()).state?.playing)
  })

  it('follows a presenter, detaches on a local seek, and rejoins where the presenter is now', () => {
    const presented = (state: ThreadReplayState | null, at: string) =>
      ThreadReplays.step(state, ThreadReplayEvent.Presented({ participant: 'bob', name: 'Bob', at }))
    const first = presented(null, 'ask')
    assert.deepStrictEqual(first.effects, [{ _tag: 'Load', at: 'ask' }], 'a follower opens the replay where the presenter is')
    const following = { ...ready('ask'), follow: first.state?.follow ?? null }
    const moved = presented(following, 'edit')
    assert.strictEqual(moved.state?.at, 'edit')
    assert.isFalse(moved.state?.follow?.detached)
    assert.strictEqual(presented(moved.state, 'hidden-marker').state?.at, 'edit', 'a marker this reader cannot see moves nothing')
    const local = scrub(moved.state ?? following, ScrubberEvents.Sought({ at: 'ask' }))
    assert.isTrue(local.state?.follow?.detached)
    const meanwhile = presented(local.state, 'done')
    assert.strictEqual(meanwhile.state?.at, 'ask', 'a detached page stays where its reader put it')
    const rejoined = scrub(meanwhile.state ?? following, ScrubberEvents.Rejoined())
    assert.strictEqual(rejoined.state?.at, 'done')
    assert.isFalse(rejoined.state?.follow?.detached)
  })
})
