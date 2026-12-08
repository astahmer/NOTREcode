import { assert, describe, it } from '@effect/vitest'
import type { Message as ThreadMessage, MessagePart, ModelChange, ParticipantRef } from '@maocode/threads/contracts'
import { Format } from '../src/web/format.ts'
import { parseBlocks } from '@maocode/docklayout/markdown'
import { type AuthorName, CallGroups, type Item, timelineItems, timelinePage, windowItems, type TimelineInput } from '../src/web/timeline.ts'

const message = (seq: number, author: ThreadMessage['author'], parts: ReadonlyArray<MessagePart>, chain?: ReadonlyArray<ParticipantRef>): ThreadMessage => {
  const base: ThreadMessage = {
    id: `m${seq}`,
    thread: 't1',
    seq,
    parts,
    author,
    onBehalfOf: chain?.at(0) ?? null,
    correlationId: `c${seq}`,
    at: seq,
  }
  return chain === undefined ? base : { ...base, chain }
}

const me = { id: 'web-dev', kind: 'human', installation: null } as const
const agent = { id: 'agent:default', kind: 'agent', installation: null } as const

const input = (overrides: Partial<TimelineInput>): TimelineInput => ({
  messages: [],
  live: { runId: '', step: 0, text: '', calls: [] },
  toolStatus: {},
  me: 'web-dev',
  defaultAuthor: 'agent:default',
  busy: false,
  ...overrides,
})

/** The rows without the time dividers: what each case below is about. */
const rows = (options: TimelineInput) => timelineItems(options).filter(item => item._tag !== 'Divider')

const stamped = (seq: number, runId: string, step: number, text: string) =>
  message(seq, agent, [
    { _tag: 'Text', text },
    { _tag: 'Extension', kind: 'agent.step', data: { runId, step, promptThrough: seq } },
  ])

describe('timeline', () => {
  it('ends each finished agent turn with a footer row, not the one still running', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'First step'),
      stamped(3, 'r1', 2, 'Second step'),
      message(4, me, [{ _tag: 'Text', text: 'Two' }]),
      stamped(5, 'r2', 1, 'Working'),
    ]
    const tags = (busy: boolean) =>
      rows(input({ messages, busy, live: { runId: busy ? 'r2' : '', step: 2, text: '', calls: [] } })).map(item =>
        item._tag === 'TurnEnd' ? `end:${item.runId}` : item._tag,
      )
    // A finished turn folds its interim steps above its answer; the one still running shows every step.
    assert.deepStrictEqual(tags(true), ['User', 'Fold', 'Prose', 'end:r1', 'User', 'Prose', 'Working'])
    assert.deepStrictEqual(tags(false), ['User', 'Fold', 'Prose', 'end:r1', 'User', 'Prose', 'end:r2'])
  })

  it('marks the footer of the newest finished turn as latest, never one a message or a running turn follows', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'First'),
      message(3, me, [{ _tag: 'Text', text: 'Two' }]),
      stamped(4, 'r2', 1, 'Second'),
    ]
    const ends = (options: TimelineInput) => rows(options).flatMap(item => (item._tag === 'TurnEnd' ? [`${item.runId}:${item.latest}`] : []))
    assert.deepStrictEqual(ends(input({ messages })), ['r1:false', 'r2:true'])
    // A person just wrote again: the turn before it is no longer the end of the thread.
    assert.deepStrictEqual(ends(input({ messages: [...messages, message(5, me, [{ _tag: 'Text', text: 'Three' }])] })), ['r1:false', 'r2:false'])
    assert.deepStrictEqual(ends(input({ messages, busy: true, live: { runId: 'r3', step: 1, text: '', calls: [] } })), ['r1:false', 'r2:false'])
  })

  it('a human message inside a run (a steer, a request for changes) leaves that run one footer, after its last step', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'One' }]),
      stamped(2, 'r1', 1, 'Before the steer'),
      message(3, me, [{ _tag: 'Text', text: 'One more thing' }]),
      stamped(4, 'r1', 2, 'After the steer'),
    ]
    const tags = (busy: boolean) =>
      rows(input({ messages, busy, live: { runId: busy ? 'r1' : '', step: 3, text: '', calls: [] } })).map(item =>
        item._tag === 'TurnEnd' ? `end:${item.runId}` : item._tag,
      )
    assert.deepStrictEqual(tags(false), ['User', 'Fold', 'User', 'Prose', 'end:r1'], 'one footer, so one turn-footer slot')
    assert.deepStrictEqual(tags(true), ['User', 'Prose', 'User', 'Prose', 'Working'], 'no footer while the run goes on, and the working line')
  })

  it('a turn parked on an approval draws no Working line beside the card; a running call does (dogfood 2026-12-04 #6)', () => {
    const asked = message(1, me, [{ _tag: 'Text', text: 'Write a note' }])
    const live = { runId: 'r1', step: 1, text: '', calls: [{ callId: 'c1', operationId: 'demo.write', input: {} }] }
    const tags = (toolStatus: TimelineInput['toolStatus']) => rows(input({ messages: [asked], live, busy: true, toolStatus })).map(item => item._tag)
    assert.notInclude(tags({ c1: 'approval' }), 'Working')
    assert.include(tags({ c1: 'running' }), 'Working')
    assert.include(tags({ c0: 'running', c1: 'approval' }), 'Working', 'another call still runs')
  })

  it('draws the streamed step until its posted message arrives, then only the message', () => {
    const live = { runId: 'r1', step: 1, text: 'Hello', calls: [] }
    const asked = message(1, me, [{ _tag: 'Text', text: 'Say hi' }])
    const streaming = rows(input({ messages: [asked], live, busy: true }))
    assert.deepStrictEqual(
      streaming.map(item => item._tag === 'Prose' && item.live),
      [false, true, false],
    )

    const posted = message(2, agent, [
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
      { _tag: 'Text', text: 'Hello' },
    ])
    const settled = rows(input({ messages: [asked, posted], live, busy: true }))
    assert.deepStrictEqual(
      settled.map(item => item._tag),
      ['User', 'Prose', 'Working'],
    )
    assert.isTrue(settled.every(item => !(item._tag === 'Prose' && item.live)))
  })

  it('draws one row per call when a durable call without a step stamp posts while its call is still live', () => {
    const posted = message(2, agent, [
      { _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} },
      { _tag: 'ToolResult', callId: 'c1', output: {}, isError: false },
    ])
    const items = rows(
      input({
        messages: [posted],
        busy: true,
        live: {
          runId: 'r1',
          step: 2,
          text: 'Still working',
          calls: [
            { callId: 'c1', operationId: 'demo.write', input: {} },
            { callId: 'c2', operationId: 'demo.read', input: {} },
          ],
        },
      }),
    )
    assert.deepStrictEqual(
      items.filter(item => item._tag === 'Tool').map(item => item.callId),
      ['c1', 'c2'],
    )
    assert.isTrue(items.some(item => item._tag === 'Prose' && item.live))
  })

  it('does not hide a live call from a different run', () => {
    const posted = message(2, agent, [
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'other', step: 1 } },
      { _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} },
    ])
    const items = rows(
      input({
        messages: [posted],
        busy: true,
        live: {
          runId: 'r1',
          step: 2,
          text: '',
          calls: [{ callId: 'c1', operationId: 'demo.write', input: {} }],
        },
      }),
    )
    assert.strictEqual(items.filter(item => item._tag === 'Tool').length, 2)
  })

  it('folds a tool result into its call row and names only participants other than me and the default agent', () => {
    const items = rows(
      input({
        messages: [
          message(1, { id: 'alice', kind: 'human', installation: null }, [{ _tag: 'Text', text: 'Write it' }]),
          message(2, agent, [{ _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: { text: 'hello' } }]),
          message(3, agent, [{ _tag: 'ToolResult', callId: 'c1', output: { written: 'hello' }, isError: false }]),
          message(4, { id: 'agent:reviewer', kind: 'agent', installation: null }, [{ _tag: 'Text', text: 'Looks fine.' }]),
        ],
      }),
    )
    assert.deepStrictEqual(
      items.map(item => [item._tag, item._tag === 'Tool' ? item.status : item._tag === 'User' || item._tag === 'Prose' ? (item.author ?? '') : '']),
      [
        ['User', 'alice'],
        ['Tool', 'done'],
        ['Prose', 'reviewer'],
      ],
    )
  })

  it('names who the author acts for, from the person at the root of its delegation chain', () => {
    const auditor = { id: 'agent:auditor', kind: 'agent', installation: null } as const
    const coordinator = { id: 'agent:coordinator', kind: 'agent', installation: null } as const
    const alice = { id: 'alice', kind: 'human', installation: null } as const
    const bob = { id: 'bob', kind: 'human', installation: null } as const
    const labels = (messages: ReadonlyArray<ThreadMessage>) =>
      rows(input({ messages })).map(item => (item._tag === 'Prose' || item._tag === 'User' ? (item.author ?? '') : item._tag))
    const said = [{ _tag: 'Text', text: 'Checked.' }] as const

    assert.deepStrictEqual(labels([message(1, auditor, said, [coordinator, alice])]), ['auditor for alice'], 'the root person names the chain')
    assert.deepStrictEqual(labels([message(1, bob, said, [alice])]), ['bob for alice'], 'a human acting for someone gets the same suffix')
    assert.deepStrictEqual(labels([message(1, auditor, said)]), ['auditor'], 'no chain, no suffix')
    assert.deepStrictEqual(
      labels([message(1, auditor, said, [coordinator, { id: 'web-dev', kind: 'human', installation: null }])]),
      ['auditor'],
      'never names me as who the author acts for',
    )
    assert.deepStrictEqual(labels([message(1, auditor, said, [bob])]), ['auditor for bob'], 'the nearest-to-principal hop is not the label')
  })

  it('draws the resolved display name instead of the id, and the same label when the two agree', () => {
    const librarian = { id: 'agent:librarian', kind: 'agent', installation: null } as const
    const names = new Map<string, AuthorName>([
      ['agent:librarian', { name: 'Librarian', kind: 'agent', initials: 'LI', color: 'cobalt' }],
      ['agent:reviewer', { name: 'reviewer', kind: 'agent', initials: 'RE', color: 'green' }],
    ])
    const items = (mapped: ReadonlyMap<string, AuthorName> | undefined) => {
      const base = input({ messages: [message(1, librarian, [{ _tag: 'Text', text: 'Reading.' }])] })
      return rows(mapped === undefined ? base : { ...base, names: mapped })
    }
    const label = (item: ReturnType<typeof items>[number]) => (item._tag === 'Prose' ? (item.author ?? '') : item._tag)
    const authorName = (item: ReturnType<typeof items>[number]) => (item._tag === 'Prose' || item._tag === 'User' ? item.authorName : undefined)

    assert.deepStrictEqual(items(undefined).map(label), ['librarian'], 'no map: the id the timeline always printed')
    assert.deepStrictEqual(items(names).map(label), ['Librarian'], 'a resolved name replaces it')
    assert.deepStrictEqual(
      items(new Map([['agent:librarian', { name: 'reviewer', kind: 'agent', initials: 'RE', color: 'green' } as const]])).map(label),
      ['reviewer'],
      'the map decides the label, not the id shape',
    )
    const [withoutNames] = items(undefined)
    assert.isTrue(withoutNames?._tag === 'Prose' && withoutNames.authorName === undefined, 'no map, no chip: the view keeps its text author line')
    assert.deepStrictEqual(
      authorName(items(names)[0] ?? withoutNames ?? { _tag: 'Notice', key: '', text: '' }),
      names.get('agent:librarian'),
      'the chip draws the resolved author',
    )
  })

  it('names the principal of a delegation chain too, so a chip shows the display name at both ends', () => {
    const auditor = { id: 'agent:auditor', kind: 'agent', installation: null } as const
    const alice = { id: 'alice', kind: 'human', installation: null } as const
    const names = new Map<string, AuthorName>([
      ['agent:auditor', { name: 'Auditor', kind: 'agent', initials: 'AU', color: 'cobalt' }],
      ['alice', { name: 'Alex', kind: 'human', initials: 'AL', color: 'ink' }],
    ])
    const [item] = rows(input({ messages: [message(1, auditor, [{ _tag: 'Text', text: 'Checked.' }], [alice])], names }))
    assert.strictEqual(item?._tag === 'Prose' ? item.author : undefined, 'Auditor for Alex')
  })

  it('marks the call a run waits on', () => {
    const items = rows(
      input({ messages: [message(1, agent, [{ _tag: 'ToolCall', callId: 'c1', tool: 'demo.write', input: {} }])], toolStatus: { c1: 'approval' }, busy: true }),
    )
    assert.strictEqual(items[0]?._tag === 'Tool' ? items[0].status : undefined, 'approval')
  })

  it('draws the last page of rows and counts the earlier ones it hides', () => {
    const many = Array.from({ length: 200 }, (_, index) => message(index + 1, me, [{ _tag: 'Text', text: `#${index + 1}` }]))
    const windowed = windowItems({ items: rows(input({ messages: many })), shown: timelinePage })
    assert.strictEqual(windowed.items.length, 80)
    assert.strictEqual(windowed.earlier, 120)
    assert.strictEqual(windowed.items.at(-1)?.key, 'm200', 'the newest row is the last one drawn')

    const short = windowItems({ items: rows(input({ messages: many.slice(0, 10) })), shown: timelinePage })
    assert.strictEqual(short.items.length, 10)
    assert.strictEqual(short.earlier, 0)
  })
})

describe('markdown', () => {
  it('splits paragraphs, lists and fenced code, and keeps an unclosed fence as code', () => {
    assert.deepStrictEqual(parseBlocks('Intro line\n\n- one\n- two\n\n```ts\nconst a = 1\n```\nAfter\n\n```sh\necho'), [
      { _tag: 'Paragraph', text: 'Intro line' },
      { _tag: 'List', ordered: false, items: ['one', 'two'] },
      { _tag: 'Code', language: 'ts', text: 'const a = 1' },
      { _tag: 'Paragraph', text: 'After' },
      { _tag: 'Code', language: 'sh', text: 'echo' },
    ])
  })
})

describe('format', () => {
  it('tool names and argument summaries', () => {
    assert.strictEqual(Format.toolLabel('demo.write'), 'Demo write')
    assert.strictEqual(Format.summarizeInput({ text: 'hello' }), 'hello')
    assert.strictEqual(Format.summarizeInput({ path: 'a.ts', line: 3 }), 'path a.ts · line 3')
  })
})

describe('timeline model changes', () => {
  const change = (data: ModelChange): MessagePart => ({ _tag: 'Extension', kind: 'agent.model', data })
  const ref = (model: string, effort: string | null = null) => ({ model, provider: model.split('/')[0] ?? model, effort })

  it('draws the first model and each change as a notice inside the run, old → new with the reason', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        change({ from: null, to: ref('scripted/default'), reason: 'initial', by: 'web-dev', detail: null, runId: 'r1' }),
        { _tag: 'Text', text: 'Hello' },
      ]),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 2, promptThrough: 2 } },
        change({ from: ref('primary/m'), to: ref('backup/m', 'high'), reason: 'failover', by: null, detail: 'primary/m failed: rate-limited', runId: 'r1' }),
        { _tag: 'Text', text: 'Again' },
      ]),
    ]
    const tags = rows(input({ messages })).map(item => (item._tag === 'Notice' ? `notice:${item.text}` : item._tag))
    // The notices stay in view; the interim answer folds above the last one.
    assert.deepStrictEqual(tags, [
      'User',
      'notice:Model scripted/default',
      'Fold',
      'notice:Model primary/m → backup/m · high (failover: primary/m failed: rate-limited)',
      'Prose',
      'TurnEnd',
    ])
  })

  it('a first answer carries one receipt line under it: the machine, the account and the model that answered (owner round 37)', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Explain this repo' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        change({
          from: null,
          to: ref('anthropic/claude-opus-5-5'),
          reason: 'initial',
          by: 'web-dev',
          detail: null,
          runId: 'r1',
          via: { machine: 'm1-perso', account: 'Work' },
        }),
        { _tag: 'Text', text: 'A CLI that greets people.' },
      ]),
    ]
    const tags = rows(input({ messages })).map(item => (item._tag === 'Notice' ? `${item.receipt === true ? 'receipt' : 'notice'}:${item.text}` : item._tag))
    assert.deepStrictEqual(tags, ['User', 'Prose', 'receipt:Answered on m1-perso · Work · anthropic/claude-opus-5-5', 'TurnEnd'])
  })

  it('reads a stop that came from another surface as that surface, never as "you"', () => {
    // The same person, from their terminal: the page they read it on did not stop anything, so it names the surface.
    const stopped = (by: { id: string; as: string; via?: string }) => [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        { _tag: 'Text', text: 'Half an answer' },
      ]),
      message(3, agent, [{ _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by, reason: null } }]),
    ]
    const text = (by: { id: string; as: string; via?: string }) =>
      rows(input({ messages: stopped(by) })).flatMap(item => (item._tag === 'Notice' ? [item.text] : []))
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'cli' }), ['Stopped from the CLI'])
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'tui' }), ['Stopped from the TUI'])
    assert.deepStrictEqual(text({ id: me.id, as: 'person', via: 'web' }), ['Stopped by you'], 'their own page did stop it')
    assert.deepStrictEqual(text({ id: 'alice', as: 'person', via: 'web' }), ['Stopped by alice'], 'another person is named, never "you"')
  })

  it('draws a stopped turn as a notice that names who stopped it, by display name', () => {
    const messages = [
      message(1, me, [{ _tag: 'Text', text: 'Hi' }]),
      message(2, agent, [
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
        { _tag: 'Text', text: 'Half an answer' },
      ]),
      message(3, agent, [
        {
          _tag: 'Extension',
          kind: 'agent.interrupt',
          data: { runId: 'r1', state: 'cancelled', by: { id: 'alice', as: 'person' }, reason: 'wrong branch' },
        },
      ]),
    ]
    const names = new Map([['alice', { name: 'Alice', kind: 'human' as const, initials: 'A', color: 'cobalt' as const }]])
    const tags = rows(input({ messages, names })).map(item => (item._tag === 'Notice' ? `notice:${item.text}` : item._tag))
    assert.deepStrictEqual(tags, ['User', 'Prose', 'TurnEnd', 'notice:Stopped by Alice: wrong branch'])
    // The reader's own stop reads "you", as Slack says "You" for your own action.
    const mine = [
      ...messages.slice(0, 2),
      message(3, agent, [
        { _tag: 'Extension', kind: 'agent.interrupt', data: { runId: 'r1', state: 'cancelled', by: { id: me.id, as: 'person' }, reason: null } },
      ]),
    ]
    assert.include(
      rows(input({ messages: mine })).flatMap(item => (item._tag === 'Notice' ? [item.text] : [])),
      'Stopped by you',
    )
  })

  it('draws "Since you left" above the first message someone else posted after the reader last read, once', () => {
    const messages = [
      message(1_000, me, [{ _tag: 'Text', text: 'Do it' }]),
      stamped(2_000, 'r1', 1, 'First answer.'),
      message(3_000, me, [{ _tag: 'Text', text: 'And then?' }]),
      stamped(4_000, 'r2', 1, 'Second answer.'),
      stamped(5_000, 'r2', 2, 'Still going.'),
    ]
    const seq = (index: number) => messages[index]?.seq ?? -1
    const tags = (seenThrough: number) => rows(input({ messages, seenThrough })).map(item => item._tag)
    assert.deepStrictEqual(tags(seq(2)), ['User', 'Prose', 'TurnEnd', 'User', 'Since', 'Fold', 'Prose', 'TurnEnd'])
    assert.notInclude(tags(0), 'Since', 'a thread never read draws none')
    assert.notInclude(tags(seq(4)), 'Since', 'read to the end, nothing is new')
  })

  it('folds everything a finished turn did before its answer under one "Worked for" row, failed calls counted, and opens on request', () => {
    // A step's call and its result carry the same step stamp: that pair is one row.
    const call = (seq: number, callId: string, step: number) =>
      message(seq, agent, [
        { _tag: 'ToolCall', callId, tool: 'demo.write', input: {} },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step, promptThrough: seq } },
      ])
    const result = (seq: number, callId: string, step: number, isError: boolean) =>
      message(seq, agent, [
        { _tag: 'ToolResult', callId, output: {}, isError },
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step, promptThrough: seq } },
      ])
    const messages = [
      message(1_000, me, [{ _tag: 'Text', text: 'Do it' }]),
      call(2_000, 'c1', 1),
      result(3_000, 'c1', 1, false),
      call(4_000, 'c2', 2),
      result(5_000, 'c2', 2, true),
      call(6_000, 'c3', 3),
      result(7_000, 'c3', 3, false),
      stamped(73_000, 'r1', 9, 'Done.'),
    ]
    const shut = rows(input({ messages }))
    assert.deepStrictEqual(
      shut.map(item =>
        item._tag === 'Fold'
          ? `fold:${item.count}:${item.ms}:${item.open}${item.failed === 0 ? '' : `:failed${item.failed}`}`
          : item._tag === 'Tool'
            ? `tool:${item.status}`
            : item._tag,
      ),
      ['User', 'fold:3:72000:false:failed1', 'Prose', 'TurnEnd'],
    )
    // Open, its three settled calls side by side are one group (`Calls`, DSH's "Ran 3 commands").
    const named = (item: Item) => {
      if (item._tag === 'Fold') return `fold:${item.open}`
      if (item._tag === 'Calls') return `calls:${item.calls.map(each => each.callId).join(',')}`
      return item._tag === 'Tool' ? item.callId : item._tag
    }
    const open = rows(input({ messages, expanded: ['fold:r1'] }))
    assert.deepStrictEqual(open.map(named), ['User', 'fold:true', 'calls:c1,c2,c3', 'Prose', 'TurnEnd'])
    // `web.toolCalls: open`: the fold starts open, and the same toggle closes it.
    assert.deepStrictEqual(rows(input({ messages, foldsOpen: true })).map(named), ['User', 'fold:true', 'calls:c1,c2,c3', 'Prose', 'TurnEnd'])
    assert.deepStrictEqual(
      rows(input({ messages, foldsOpen: true, expanded: ['fold:r1'] })).map(item => (item._tag === 'Fold' ? `fold:${item.open}` : item._tag)),
      ['User', 'fold:false', 'Prose', 'TurnEnd'],
    )
    // A run still going folds nothing: its calls are the work the person is watching.
    assert.notInclude(
      rows(input({ messages, busy: true, live: { runId: 'r1', step: 10, text: '', calls: [] } })).map(item => item._tag),
      'Fold',
    )
  })

  it('draws the working line with the newest thinking line while a turn runs, and a finished turn’s thought inside its fold', () => {
    const asked = message(1_000, me, [{ _tag: 'Text', text: 'Think' }])
    const working = rows(input({ messages: [asked], busy: true, live: { runId: 'r1', step: 1, text: '', reasoning: 'first\nsecond\n', calls: [] } }))
    assert.deepStrictEqual(working.at(-1), { _tag: 'Working', key: 'working', since: 1_000, thought: 'second' })
    const thought = message(2_000, agent, [
      { _tag: 'Extension', kind: 'agent.reasoning', data: { text: 'Plan the change' } },
      { _tag: 'Text', text: 'Done.' },
      { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: 1, promptThrough: 1 } },
    ])
    const settled = rows(input({ messages: [asked, thought] }))
    assert.deepStrictEqual(
      settled.map(item => (item._tag === 'Thought' ? `thought:${item.open}` : item._tag)),
      ['User', 'Fold', 'Prose', 'TurnEnd'],
    )
  })

  it('puts a time divider above the first message, a new day and a person’s message after 30 quiet minutes, and pages without counting them', () => {
    const minute = 60_000
    const day = new Date(2026, 11, 1, 9, 0).getTime()
    const at = (seq: number, when: number, author: ThreadMessage['author'], text: string) => ({ ...message(seq, author, [{ _tag: 'Text', text }]), at: when })
    const messages = [
      at(1, day, me, 'Morning'),
      at(2, day + minute, agent, 'Hi'),
      at(3, day + 10 * minute, me, 'Soon after'),
      at(4, day + 50 * minute, me, 'After a break'),
      at(5, day + 24 * 60 * minute, me, 'Next day'),
    ]
    const items = timelineItems(input({ messages }))
    assert.deepStrictEqual(
      items.map(item => (item._tag === 'Divider' ? 'divider' : item._tag === 'User' || item._tag === 'Prose' ? item.text : item._tag)),
      ['divider', 'Morning', 'Hi', 'Soon after', 'divider', 'After a break', 'divider', 'Next day'],
    )
    // Two rows shown are two messages, each with its divider: a divider never takes a message's place in a page.
    const page = windowItems({ items, shown: 2 })
    assert.strictEqual(page.earlier, 3)
    assert.deepStrictEqual(
      page.items.map(item => item._tag),
      ['Divider', 'User', 'Divider', 'User'],
    )
  })

  describe('groups of tool calls', () => {
    // One running turn's step: its calls, each with a result unless `pending` names it.
    const step = (
      seq: number,
      calls: ReadonlyArray<{ readonly callId: string; readonly tool?: string; readonly isError?: boolean; readonly pending?: boolean }>,
    ) =>
      message(seq, agent, [
        ...calls.map((call): MessagePart => ({ _tag: 'ToolCall', callId: call.callId, tool: call.tool ?? 'shell.run', input: { command: call.callId } })),
        ...calls.flatMap((call): ReadonlyArray<MessagePart> =>
          call.pending === true ? [] : [{ _tag: 'ToolResult', callId: call.callId, output: {}, isError: call.isError === true }],
        ),
        { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: seq, promptThrough: seq } },
      ])
    const asked = message(1, me, [{ _tag: 'Text', text: 'Run them' }])
    const live = { runId: 'r1', step: 99, text: '', calls: [] }
    const shape = (items: ReadonlyArray<Item>) =>
      items.map(item => {
        if (item._tag === 'Calls') return `calls(${item.open ? 'open' : 'shut'}):${item.calls.map(call => call.callId).join(',')}`
        return item._tag === 'Tool' ? `tool:${item.callId}` : item._tag
      })

    it('draws settled calls side by side as one closed group keyed by its first call, and a lone call as its row', () => {
      const messages = [
        asked,
        step(2, [{ callId: 'a' }, { callId: 'b' }]),
        step(3, [{ callId: 'c', isError: true }]),
        stamped(4, 'r1', 4, 'Between'),
        step(5, [{ callId: 'd' }]),
      ]
      const items = rows(input({ messages, busy: true, live }))
      assert.deepStrictEqual(shape(items), ['User', 'calls(shut):a,b,c', 'Prose', 'tool:d', 'Working'])
      const group = CallGroups.of(items, 'b')
      assert.strictEqual(group?.key, CallGroups.key('tool:r1:2:a'))
      assert.strictEqual(group?.calls[2]?.status, 'failed')
    })

    it('keeps a call still running or waiting on a person out of the group, which it ends', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'b' }, { callId: 'c', pending: true }]), step(3, [{ callId: 'd' }, { callId: 'e' }])]
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live }))), ['User', 'calls(shut):a,b', 'tool:c', 'calls(shut):d,e', 'Working'])
      // Parked on the person, the turn draws no Working line: the approval card is the signal.
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, toolStatus: { c: 'approval' } }))), [
        'User',
        'calls(shut):a,b',
        'tool:c',
        'calls(shut):d,e',
      ])
    })

    it('leaves a call that carries a card out of the group', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'q', tool: 'questions.ask' }, { callId: 'b' }])]
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, pinned: tool => tool === 'questions.ask' }))), [
        'User',
        'tool:a',
        'tool:q',
        'tool:b',
        'Working',
      ])
    })

    it('opens on its own key, and stays open while a call in it is open', () => {
      const messages = [asked, step(2, [{ callId: 'a' }, { callId: 'b' }])]
      const key = CallGroups.key('tool:r1:2:a')
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, expanded: [key] }))), ['User', 'calls(open):a,b', 'Working'])
      assert.deepStrictEqual(shape(rows(input({ messages, busy: true, live, expanded: ['b'] }))), ['User', 'calls(open):a,b', 'Working'])
    })

    // Owner round 52 (DSH's transcript): the Thought rows between a turn's calls collapse into the run of calls, so
    // "Ran 3 commands" stands for the calls and the thinking between them; one after the last call keeps its row.
    it('takes the thoughts before and between its calls into the group, in order, and leaves a trailing thought its row', () => {
      const thought = (seq: number, text: string) =>
        message(seq, agent, [
          { _tag: 'Extension', kind: 'agent.reasoning', data: { text } },
          { _tag: 'Extension', kind: 'agent.step', data: { runId: 'r1', step: seq, promptThrough: seq } },
        ])
      const messages = [
        asked,
        thought(2, 'Look first'),
        step(3, [{ callId: 'a' }]),
        thought(4, 'Then list'),
        step(5, [{ callId: 'b' }]),
        step(6, [{ callId: 'c' }]),
        thought(7, 'Wrap up'),
      ]
      const items = rows(input({ messages, busy: true, live }))
      assert.deepStrictEqual(shape(items), ['User', 'calls(shut):a,b,c', 'Thought', 'Working'])
      const group = items.find(item => item._tag === 'Calls')
      assert.deepStrictEqual(group?._tag === 'Calls' ? group.thoughts.map(each => [each.text, each.before]) : [], [
        ['Look first', 0],
        ['Then list', 1],
      ])
      // An open thought inside the group keeps the group open, as an open call does.
      const opened = rows(input({ messages, busy: true, live, expanded: [group?._tag === 'Calls' ? (group.thoughts[1]?.key ?? '') : ''] }))
      assert.deepStrictEqual(shape(opened), ['User', 'calls(open):a,b,c', 'Thought', 'Working'])
      // A lone call keeps its thought as a row of its own: nothing to collapse into.
      assert.deepStrictEqual(shape(rows(input({ messages: [asked, thought(2, 'Look'), step(3, [{ callId: 'a' }])], busy: true, live }))), [
        'User',
        'Thought',
        'tool:a',
        'Working',
      ])
    })
  })

  describe('a message part a plugin draws', () => {
    const report = message(5, { id: 'delegation:t1', kind: 'automation', installation: null }, [
      { _tag: 'Text', text: 'Subagent result (1 reported):\n\n### Parser — completed' },
      { _tag: 'Extension', kind: 'delegation.results', data: { children: [], resumed: [] } },
    ])

    it('stands for its message, whose text is left out', () => {
      const items = rows(input({ messages: [report], partViews: kind => kind === 'delegation.results' }))
      assert.deepStrictEqual(items, [
        { _tag: 'Part', key: 'part:m5:1', kind: 'delegation.results', messageId: 'm5', data: { children: [], resumed: [] }, at: 5 },
      ])
    })

    it('leaves the message as it was when no plugin draws the part', () => {
      assert.deepStrictEqual(
        rows(input({ messages: [report] })).map(item => item._tag),
        ['Prose'],
      )
    })
  })
})

/** An answer's copies of the files it names (`AttachmentRef.named`) and the reasons for the others, carried by its rows. */
describe('the pictures an answer names', () => {
  it('maps each named path to its copy, and each uncopied one to why', () => {
    const [prose] = rows(
      input({
        messages: [
          message(1, agent, [
            { _tag: 'Text', text: 'Shots: ![a](/tmp/a.png) ![b](/root/b.png)' },
            { _tag: 'AttachmentRef', uri: 'artifact:sha256:aa', mediaType: 'image/png', name: 'a.png', named: '/tmp/a.png' },
            { _tag: 'Extension', kind: 'artifacts.unshown-media', data: { items: [{ path: '/root/b.png', reason: 'outside' }] } },
          ]),
        ],
      }),
    )
    assert(prose?._tag === 'Prose')
    assert.deepStrictEqual(prose.media, { '/tmp/a.png': 'artifact:sha256:aa' })
    assert.deepStrictEqual(prose.unshown, { '/root/b.png': 'outside' })
  })
})
