import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import { Message } from '@notrecode/threads/contracts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Schema } from 'effect'

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const said = (thread: string, input: { readonly seq?: number; readonly text?: string; readonly kind?: 'agent' | 'human' } = {}) =>
  Schema.decodeUnknownSync(Message)({
    id: `${thread}-${input.seq ?? 1}`,
    thread,
    seq: input.seq ?? 1,
    parts: [{ _tag: 'Text', text: input.text ?? 'see shot.png' }],
    author: { id: input.kind ?? 'agent', kind: input.kind ?? 'agent', installation: null },
    onBehalfOf: null,
    correlationId: '',
    at: 1,
  })

describe('the image preview card', () => {
  // Owner 2026-12-17: a picture hovered while its thread was left stayed "Reading the image…" when the thread came back.
  it('reads a picture again when its thread comes back before the first read answered', () => {
    const first = { ...openThread(ThreadViewPart.init().model, 't1', 'One', undefined), messages: [said('t1')] }
    const reading = ThreadViewPart.update(first, ThreadViewMessage.PreviewedImage({ uri: 'shot.png' }))
    assert.strictEqual(reading.model.thumbs['shot.png'], '', 'the read is out')

    const away = { ...openThread(reading.model, 't2', 'Two', undefined), messages: [said('t2')] }
    const back = openThread(away, 't1', 'One', undefined)
    const again = ThreadViewPart.update(back, ThreadViewMessage.PreviewedImage({ uri: 'shot.png' }))

    assert.deepStrictEqual(
      again.commands.filter(command => command.name === 'LoadThumb').map(command => argsOf(command)),
      [{ uri: 'shot.png', threadId: 't1', seq: 1 }],
    )
  })

  it('names the agent message that names a path, so the server can copy a picture the page may not read', () => {
    const opened = { ...openThread(ThreadViewPart.init().model, 't1', 'One', undefined), messages: [said('t1')] }
    const step = ThreadViewPart.update(opened, ThreadViewMessage.PreviewedImage({ uri: 'other.png' }))
    assert.deepStrictEqual(
      step.commands.map(command => argsOf(command)),
      [{ uri: 'other.png', threadId: 't1' }],
      'a path no agent message names is read as it is',
    )
  })
})

// Owner 2026-12-19: a broken image link should look broken without a hover, from one check of the whole thread.
describe('the image links a thread names', () => {
  const snapshot = (messages: ReadonlyArray<Message>) =>
    ThreadViewPart.update(
      openThread(ThreadViewPart.init().model, 't1', 'One', undefined),
      Schema.decodeUnknownSync(ThreadViewMessage)({ _tag: 'ReceivedMessages', event: { _tag: 'Snapshot', thread: 't1', messages, cursor: messages.length } }),
    )

  it('are checked in one call when the thread opens, leaving out what an agent names', () => {
    const opened = snapshot([
      said('t1', { seq: 1, kind: 'human', text: 'look at /etc/a.png and docs/b.jpg' }),
      said('t1', { seq: 2, kind: 'human', text: 'and /etc/c.webp' }),
      said('t1', { seq: 3, text: 'saved shot.png' }),
    ])
    const checks = opened.commands.filter(command => command.name === 'CheckNamedImages')
    assert.deepStrictEqual(
      checks.map(command => argsOf(command)),
      [
        {
          entries: [
            { text: 'look at /etc/a.png and docs/b.jpg', skip: [] },
            { text: 'and /etc/c.webp', skip: [] },
          ],
          threadId: 't1',
        },
      ],
    )
  })

  // Owner, 2026-12-24: a picture in another workspace of the project stayed refused, because the page took the reason
  // recorded for the agent's post as the last word and never asked for its reader.
  it('shown in place are read by the page even when the post was refused them, and never when it carries a copy', () => {
    const text = '![](/w/other/a.png) ![](/tmp/b.png)'
    const posted = Schema.decodeUnknownSync(Message)({
      ...Schema.encodeUnknownSync(Message)(said('t1', { text })),
      parts: [
        { _tag: 'Text', text },
        { _tag: 'AttachmentRef', uri: 'artifact:sha256:bb', mediaType: 'image/png', name: 'b.png', named: '/tmp/b.png' },
        { _tag: 'Extension', kind: 'artifacts.unshown-media', data: { items: [{ path: '/w/other/a.png', reason: 'outside this thread’s workspace' }] } },
      ],
    })
    const reads = snapshot([posted]).commands.filter(command => command.name === 'ReadEmbeds')
    assert.deepStrictEqual(
      reads.map(command => argsOf(command)),
      [{ entries: [{ text, skip: ['/tmp/b.png'] }] }],
    )
  })

  it('mark each path the server refused, and nothing an agent names or a read already drew', () => {
    const opened = snapshot([said('t1', { seq: 1, kind: 'human', text: '/etc/a.png docs/b.jpg' }), said('t1', { seq: 2, text: 'shot.png' })])
    const drawn = { ...opened.model, thumbs: { ...opened.model.thumbs, 'docs/b.jpg': 'data:image/jpeg;base64,AA' } }
    const step = ThreadViewPart.update(
      drawn,
      ThreadViewMessage.CheckedNamedImages({
        unreadable: [
          { uri: '/etc/a.png', reason: '/etc/a.png is outside the workspace' },
          { uri: 'docs/b.jpg', reason: 'gone' },
          { uri: 'shot.png', reason: 'not found' },
        ],
      }),
    )
    assert.deepStrictEqual(step.model.unreadable, { '/etc/a.png': '/etc/a.png is outside the workspace' })
  })
})
