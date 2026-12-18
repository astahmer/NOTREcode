import type { Command } from '@effect/ui'
import { assert, describe, it } from '@effect/vitest'
import { Message } from '@notrecode/threads/contracts'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Schema } from 'effect'

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const said = (thread: string) =>
  Schema.decodeUnknownSync(Message)({
    id: `${thread}-1`,
    thread,
    seq: 1,
    parts: [{ _tag: 'Text', text: 'see shot.png' }],
    author: { id: 'agent', kind: 'agent', installation: null },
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
