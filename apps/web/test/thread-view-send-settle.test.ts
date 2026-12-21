import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage } from '@notrecode/threads/contracts'
import type { Item } from '@notrecode/threads/timeline'
import { openThread, Recording, ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Option, Schema } from 'effect'

/**
 * Owner 2026-12-14: every send flickered for half a second, the sent message drawn twice (the sending bubble and the
 * server's copy) and then jumping into place. The rows the timeline draws are read after every update between the press
 * and the settled turn: the message is one row, under one key, in one place, from the press on.
 */

const decode = Schema.decodeUnknownSync(ThreadViewMessage)
/** The id a `SendMessage` command names its send by. */
const decodeSent = Schema.decodeUnknownOption(Schema.Struct({ correlationId: Schema.String }))

const send = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message).model

const minute = 60_000
const base = Date.UTC(2026, 11, 14, 9, 0)

const message = (seq: number, at: number, author: 'alice' | 'agent:default', parts: ThreadMessage['parts']): ThreadMessage => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts,
  author: { id: author, kind: author === 'alice' ? 'human' : 'agent', installation: null },
  onBehalfOf: null,
  correlationId: `c${seq}`,
  at,
})

const arrived = (posted: ThreadMessage) => decode({ _tag: 'ReceivedMessages', event: { _tag: 'Delta', message: posted, cursor: posted.seq } })

const picture = { name: 'shot.png', mediaType: 'image/png', size: 70, dataUrl: 'data:image/png;base64,AAAA', imageRef: '@Image1' }

/** Alice's page on t1 after one exchange, her draft typed. */
const idle = (options: { readonly draft: string; readonly pending?: ThreadViewModel['pending'] }): ThreadViewModel => {
  const opened = openThread(ThreadViewPart.init().model, 't1', 'Banner', undefined)
  const known = send(opened, ThreadViewMessage.ReceivedContext({ me: 'alice', agentId: 'default', model: 'scripted/default', agents: {}, profiles: [] }))
  const history = [
    message(1, base, 'alice', [{ _tag: 'Text', text: 'Hello' }]),
    message(2, base + minute, 'agent:default', [
      { _tag: 'Text', text: 'Hi' },
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'run-0', step: 1 } },
    ]),
  ]
  const loaded = history.reduce((model, posted) => send(model, arrived(posted)), known)
  // A finished turn leaves its last step's run id behind (`idleTurn`).
  return { ...loaded, draft: options.draft, pending: options.pending ?? [], live: { runId: 'run-0', step: 1, text: '', reasoning: '', calls: [] } }
}

/** One frame as the reader sees it: each row's tag and key, and the text of each person's bubble. */
const frame = (model: ThreadViewModel) =>
  Recording.timeline(model).items.map((item: Item) => ({ tag: item._tag, key: item.key, text: item._tag === 'User' ? item.text : '' }))

/** Where the message sits among the rows: a date line is drawn by the view only when the time earns it (checked below). */
const rowsOf = (frames: ReadonlyArray<ReturnType<typeof frame>>, text: string) =>
  frames.map(rows =>
    rows.filter(row => row.tag !== 'Divider').flatMap((row, index) => (row.tag === 'User' && row.text === text ? [{ key: row.key, index }] : [])),
  )

/** Replays the press, the server's copy, the run's answer and its first step, keeping the frame after each one. */
const sendAndSettle = (start: ThreadViewModel, echo: ThreadMessage) => {
  const steps = [
    ThreadViewMessage.Submitted({}),
    arrived(echo),
    ThreadViewMessage.StartedRun({ runId: 'run-1' }),
    decode({ _tag: 'ReceivedAgentEvent', event: { _tag: 'StepStarted', runId: 'run-1', threadId: 't1', step: 1 } }),
  ]
  const models = steps.reduce<ReadonlyArray<ThreadViewModel>>((done, step) => [...done, send(done.at(-1) ?? start, step)], [])
  return models.map(frame)
}

describe('a sent message settles in place', () => {
  it('is drawn once, under one key, at one place, from the press to the running turn', () => {
    const frames = sendAndSettle(idle({ draft: 'Fix the banner' }), message(3, base + 2 * minute, 'alice', [{ _tag: 'Text', text: 'Fix the banner' }]))
    const sent = rowsOf(frames, 'Fix the banner')
    sent.forEach((rows, at) => assert.lengthOf(rows, 1, `frame ${at} draws the message once: ${JSON.stringify(frames[at])}`))
    assert.strictEqual(new Set(sent.map(rows => rows[0]?.key)).size, 1, `one key throughout: ${JSON.stringify(sent)}`)
    assert.strictEqual(new Set(sent.map(rows => rows[0]?.index)).size, 1, `one place throughout: ${JSON.stringify(sent)}`)
    // What was drawn above it stays as it was: the finished turn keeps its footer while the new one starts.
    const above = frames.map(rows => {
      const drawn = rows.filter(row => row.tag !== 'Divider')
      return JSON.stringify(
        drawn.slice(
          0,
          drawn.findIndex(row => row.text === 'Fix the banner'),
        ),
      )
    })
    assert.strictEqual(new Set(above).size, 1, `the rows above never change: ${above.join(' | ')}`)
  })

  it('after a quiet half hour, its date line is the same row before and after the server answered', () => {
    const start = idle({ draft: 'Back again' })
    const frames = sendAndSettle(start, message(3, base + 3 * 60 * minute, 'alice', [{ _tag: 'Text', text: 'Back again' }]))
    const dividers = frames.map(rows => rows.flatMap(row => (row.tag === 'Divider' ? [row.key] : [])).at(-1))
    assert.strictEqual(new Set(dividers).size, 1, `the line above the message keeps its key: ${JSON.stringify(dividers)}`)
  })

  it('with a picture, the bubble keeps its picture key as the server copy replaces the picked bytes', () => {
    const start = idle({ draft: 'what is wrong in @Image1 ', pending: [picture] })
    const echo = message(3, base + 2 * minute, 'alice', [
      { _tag: 'Text', text: 'what is wrong in @Image1' },
      { _tag: 'AttachmentRef', uri: 'artifact:shot', mediaType: 'image/png', name: 'shot.png', size: 70, imageRef: '@Image1' },
    ])
    const steps = [ThreadViewMessage.Submitted({}), arrived(echo), ThreadViewMessage.StartedRun({ runId: 'run-1' })]
    const models = steps.reduce<ReadonlyArray<ThreadViewModel>>((done, step) => [...done, ThreadViewPart.update(done.at(-1) ?? start, step).model], [])
    const sent = rowsOf(models.map(frame), 'what is wrong in @Image1')
    sent.forEach((rows, at) => assert.lengthOf(rows, 1, `frame ${at} draws the message once`))
    assert.strictEqual(new Set(sent.map(rows => rows[0]?.key)).size, 1)
    const settled = models.at(-1)
    assert.strictEqual(settled?.thumbs['artifact:shot'], picture.dataUrl, 'the server copy shows the picked picture while its thumbnail would load')
  })

  it('a send that did not post leaves no bubble behind', () => {
    const start = idle({ draft: 'Fix the banner' })
    const pressed = send(start, ThreadViewMessage.Submitted({}))
    const failed = send(pressed, ThreadViewMessage.SendFailed({ message: 'offline', tag: 'Offline', posted: false }))
    assert.lengthOf(rowsOf([frame(failed)], 'Fix the banner')[0] ?? [], 0)
    assert.strictEqual(failed.draft, 'Fix the banner')
  })

  it('a message sent while a turn runs is drawn once, by the server copy, with its steer status', () => {
    const start = { ...idle({ draft: 'also the footer' }), busy: true, runId: 'run-0' }
    const steps = [
      ThreadViewMessage.Submitted({}),
      arrived(message(3, base + 2 * minute, 'alice', [{ _tag: 'Text', text: 'also the footer' }])),
      ThreadViewMessage.Steered({ runId: 'run-0', delivered: 'joined', messageId: 'm3', mode: 'next-step' }),
    ]
    const models = steps.reduce<ReadonlyArray<ThreadViewModel>>((done, step) => [...done, send(done.at(-1) ?? start, step)], [])
    const sent = rowsOf(models.map(frame), 'also the footer')
    assert.deepStrictEqual(
      sent.map(rows => rows.length),
      [0, 1, 1],
    )
    assert.strictEqual(sent[1]?.[0]?.key, sent[2]?.[0]?.key)
  })
})

/**
 * Multiplayer M54: in a thread another installation hosts, every person of every other installation writes under a did,
 * so "the next human message under a did" settled this page's bubble on a third installation's words. The press stamps
 * its send with a correlation id of this page's own, which the host keeps on its copy; only that copy settles it.
 */
describe("a message sent in another installation's thread settles on its own copy", () => {
  const thread = 'notre://did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/thread/t1'
  const bobKey = { id: 'did:key:z6MkiL5PPcjh6S214Xq7n6aPtuwvT4hFbsvGyEZpkB8rWHyg', kind: 'human', installation: null } as const
  const carolKey = { id: 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH', kind: 'human', installation: null } as const
  const posted = (seq: number, author: ThreadMessage['author'], text: string, correlationId: string): ThreadMessage => ({
    id: `m${seq}`,
    thread,
    seq,
    parts: [{ _tag: 'Text', text }],
    author,
    onBehalfOf: null,
    correlationId,
    at: base + seq * minute,
  })
  const peered = (draft: string): ThreadViewModel => {
    const opened = openThread(ThreadViewPart.init().model, thread, 'Banner', undefined)
    const known = send(opened, ThreadViewMessage.ReceivedContext({ me: 'bob', agentId: 'default', model: 'scripted/default', agents: {}, profiles: [] }))
    return { ...send(known, arrived(posted(1, { id: 'josselin', kind: 'human', installation: null }, 'Retries?', 'c1'))), draft }
  }
  const pendingOf = (model: ThreadViewModel) =>
    Recording.timeline(model).items.flatMap((item: Item) => (item._tag === 'User' ? [`${item.text}:${item.pending === true}`] : []))
  const sentWith = (step: ReturnType<typeof ThreadViewPart.update>) => {
    const command = step.commands.find(each => each.name === 'SendMessage')
    return command === undefined || command._tag === 'Interrupt'
      ? undefined
      : Option.getOrUndefined(Option.map(decodeSent(command.args), args => args.correlationId))
  }

  it("stays Sending… under a third installation's message, and settles on the copy carrying its correlation id", () => {
    const pressed = ThreadViewPart.update(peered('Ask the scout'), ThreadViewMessage.Submitted({}))
    const correlationId = sentWith(pressed)
    assert.isString(correlationId)
    assert.notStrictEqual(correlationId, '', 'the press names its send')
    const carols = send(pressed.model, arrived(posted(2, carolKey, 'Mine first', 'carol-web:7')))
    assert.deepStrictEqual(pendingOf(carols), ['Retries?:false', 'Mine first:false', 'Ask the scout:true'])
    const settled = send(carols, arrived(posted(3, bobKey, 'Ask the scout', correlationId ?? '')))
    assert.deepStrictEqual(pendingOf(settled), ['Retries?:false', 'Mine first:false', 'Ask the scout:false'])
  })

  it('names each press apart, and a retry of a send that may have posted keeps its name', () => {
    const first = ThreadViewPart.update(peered('One'), ThreadViewMessage.Submitted({}))
    const failed = send(first.model, ThreadViewMessage.SendFailed({ message: 'offline', tag: 'Offline', posted: false, key: 'k1' }))
    const retried = ThreadViewPart.update(failed, ThreadViewMessage.Submitted({}))
    assert.strictEqual(sentWith(retried), sentWith(first), 'the same send, perhaps already posted, keeps the id its copy carries')
    const landed = send(send(retried.model, arrived(posted(2, bobKey, 'One', sentWith(first) ?? ''))), ThreadViewMessage.StartedRun({ runId: 'run-1' }))
    const next = ThreadViewPart.update({ ...landed, draft: 'Two', busy: false }, ThreadViewMessage.Submitted({}))
    assert.notStrictEqual(sentWith(next), sentWith(first), 'the next send is another')
  })

  it("a send in this installation's own thread is stamped as before", () => {
    const local = ThreadViewPart.update(idle({ draft: 'Fix the banner' }), ThreadViewMessage.Submitted({}))
    assert.strictEqual(sentWith(local), '')
  })
})
