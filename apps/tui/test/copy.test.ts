import { assert, describe, it } from '@effect/vitest'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { Update } from '../src/app/update.ts'

/**
 * `/copy` copies the last assistant message of the open thread through the TUI's own clipboard path (`Next.copy`, which
 * the runtime writes as OSC 52 after the frame is drawn), like the result inspector's Copy and a transcript selection.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }
const agent = { id: 'agent:default', kind: 'agent' as const, installation: null }

const thread: Thread = {
  id: 't1',
  title: 'Fix the flaky watcher test',
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 5,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
}

const message = (seq: number, from: typeof human | typeof agent, parts: ReadonlyArray<Message['parts'][number]>): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts,
  author: from,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
})

const text = (value: string): Message['parts'][number] => ({ _tag: 'Text', text: value })

const base = (messages: ReadonlyArray<Message> = [], change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread],
  selected: 't1',
  messages,
  focus: 'composer',
  ...change,
})

const char = (value: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text: value } } })
const key = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })

const type = (model: Model, value: string): Model => {
  let next = model
  for (const character of value) next = Update.apply(next, char(character)).model
  return next
}

describe('/copy', () => {
  it('is a local slash row that copies the last assistant message through the TUI clipboard path', () => {
    const rows = Slash.rows(base([], { composer: { text: '/cop', caret: 4 } }))
    const row = rows.find(entry => entry.name === 'copy')
    assert.isDefined(row)
    assert.strictEqual(row?.label, '/copy')
    assert.strictEqual(row?.argument, 'none')

    const start = base([
      message(1, human, [text('Why does the watcher test flake?')]),
      message(2, agent, [text('It races its first event with the ready line.')]),
    ])
    const ran = Update.apply(type(start, '/copy'), key('return'))
    assert.deepStrictEqual(ran.copy, { _tag: 'Text', text: 'It races its first event with the ready line.' })
    assert.strictEqual(ran.model.notice, 'copied the last assistant message')
    assert.strictEqual(ran.model.composer.text, '', 'the draft is cleared as for any command')
    assert.deepStrictEqual(ran.commands, [])
  })

  it('takes the last assistant message even when the person wrote after it, and joins its text parts', () => {
    const start = base([
      message(1, agent, [text('first answer')]),
      message(2, agent, [text('one'), { _tag: 'ToolCall', callId: 'c1', tool: 'read', input: {} }, text('two')]),
      message(3, human, [text('a follow-up with no answer yet')]),
    ])
    const ran = Update.apply(type(start, '/copy'), key('return'))
    assert.deepStrictEqual(ran.copy, { _tag: 'Text', text: 'one\ntwo' })
    assert.strictEqual(ran.model.notice, 'copied the last assistant message')
  })

  it('says clearly that there is no assistant message to copy, and copies nothing', () => {
    const onlyHuman = Update.apply(type(base([message(1, human, [text('hello?')])]), '/copy'), key('return'))
    assert.strictEqual(onlyHuman.copy, undefined)
    assert.strictEqual(onlyHuman.model.notice, 'no assistant message to copy')

    const draft = Update.apply(type(base([], { selected: null }), '/copy'), key('return'))
    assert.strictEqual(draft.copy, undefined)
    assert.strictEqual(draft.model.notice, 'no assistant message to copy')
  })
})
