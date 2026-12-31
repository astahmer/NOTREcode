import { assert, describe, it } from '@effect/vitest'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { Look } from '../src/app/look.ts'
import { step } from '../src/app/loop.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { darkTheme } from '../src/app/theme.ts'
import { Timeline } from '../src/app/timeline.ts'
import { TuiControl } from '../src/app/ui-control.ts'
import { Update } from '../src/app/update.ts'

/**
 * `/raw` toggles Codex's raw output mode (`codex-rs/tui/src/chatwidget.rs`): the transcript is shown as plain source
 * text for clean terminal selection, and back as rich Markdown rendering when switched off.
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

const linesOf = (model: Model, width = 60): string =>
  Timeline.of(model, width, darkTheme)
    .rows.map(row => row.spans.map(span => span.text).join(''))
    .join('\n')

const transcript = (): ReadonlyArray<Message> => [
  message(1, human, [text('Please **format** this\n\nfor copying')]),
  message(2, agent, [text('- first item\n- second item\n\n| Col | Value |\n| --- | --- |\n| code | `x = 1` |\n\n```sh\necho hi\n```')]),
  message(3, agent, [{ _tag: 'ToolCall', callId: 'c1', tool: 'read', input: { path: 'README.md' } }]),
  message(4, agent, [{ _tag: 'ToolResult', callId: 'c1', output: 'the needle', isError: false }]),
]

describe('/raw', () => {
  it('is a local slash row with an optional on|off argument', () => {
    const rows = Slash.rows(base([], { composer: { text: '/ra', caret: 3 } }))
    const row = rows.find(entry => entry.name === 'raw')
    assert.isDefined(row)
    assert.strictEqual(row?.label, '/raw [on|off]')
    assert.strictEqual(row?.argument, 'optional')
  })

  it('toggles raw mode bare, and accepts on and off with a usage line for anything else', () => {
    const start = base([message(1, human, [text('hello')])])
    const on = Update.apply(type(start, '/raw'), key('return'))
    assert.isTrue(on.model.raw)
    assert.strictEqual(on.model.notice, 'Raw output mode on: transcript text is shown for clean terminal selection.')
    assert.strictEqual(on.model.composer.text, '')
    assert.deepStrictEqual(on.commands, [])

    const off = Update.apply(type(on.model, '/raw'), key('return'))
    assert.isFalse(off.model.raw)
    assert.strictEqual(off.model.notice, 'Raw output mode off: rich transcript rendering restored.')

    const explicitOff = Update.apply(type(base([], { raw: true }), '/raw off'), key('return'))
    assert.isFalse(explicitOff.model.raw)
    assert.strictEqual(explicitOff.model.notice, 'Raw output mode off: rich transcript rendering restored.')

    const explicitOn = Update.apply(type(base([]), '/raw on'), key('return'))
    assert.isTrue(explicitOn.model.raw)

    const bad = Update.apply(type(base([], { raw: true }), '/raw maybe'), key('return'))
    assert.isTrue(bad.model.raw)
    assert.strictEqual(bad.model.notice, 'usage: /raw [on|off]')
  })

  it('draws the transcript as plain source text and restores the rich rendering when turned off', () => {
    const messages = transcript()
    const richBefore = linesOf(base(messages))
    assert.include(richBefore, '│', 'rich tables use box drawing')
    assert.include(richBefore, '• first item', 'rich lists use bullets')

    const raw = linesOf(base(messages, { raw: true }))
    assert.strictEqual(
      raw,
      [
        'Please **format** this',
        '',
        'for copying',
        '- first item',
        '- second item',
        '',
        '| Col | Value |',
        '| --- | --- |',
        '| code | `x = 1` |',
        '',
        '```sh',
        'echo hi',
        '```',
        'read {"path":"README.md"}',
        'the needle',
      ].join('\n'),
    )
    assert.notInclude(raw, '│')
    assert.notInclude(raw, '•')

    const rawTimeline = Timeline.of(base(messages, { raw: true }), 60, darkTheme)
    for (const row of rawTimeline.rows) {
      if (row.spans.length === 0) continue
      assert.strictEqual(row.spans.length, 1, 'a raw line carries no styled inline spans')
      assert.deepStrictEqual(row.spans[0]?.style, darkTheme.text)
      assert.isUndefined(row.fill)
    }

    assert.strictEqual(linesOf(base(messages)), richBefore, 'turning raw off restores the rich transcript')
  })

  it('shows repeated answers verbatim instead of folding them as rich mode does', () => {
    const repeated = [message(1, agent, [text('same answer')]), message(2, agent, [text('same answer')])]
    assert.include(linesOf(base(repeated)), 'the same answer as above')
    assert.strictEqual(linesOf(base(repeated, { raw: true })), 'same answer\nsame answer')
  })

  it('draws a command as a terminal does when the look sets rawCommands, as the Codex CLI raw mode does', () => {
    const look = {
      approvalRecord: { once: '✔ You **approved** codex to run {command} **this time**', thread: '', rejected: '' },
      rawCommands: { command: '$ ', ok: '✓', failed: '✗ ({code})', took: ' • {duration}' },
    }
    const shell = (
      callId: string,
      command: string,
      output: { readonly status: string; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly durationMs?: number },
    ): ReadonlyArray<Message> => [
      message(1, agent, [{ _tag: 'ToolCall', callId, tool: 'shell.run', input: { command } }]),
      message(2, agent, [{ _tag: 'ToolResult', callId, output: { _tag: 'Completed', stdoutDropped: 0, stderrDropped: 0, ...output }, isError: false }]),
    ]
    const ran = shell('c1', "printf 'hello\\n' > notes.txt", { status: 'exited', exitCode: 0, stdout: '', stderr: '', durationMs: 0 })
    const said = [...ran, message(3, agent, [text('Created `notes.txt`.')])]
    assert.strictEqual(
      linesOf(base(said, { raw: true, look, decisions: { c1: 'once' } }), 80),
      ["You approved codex to run printf 'hello\\n' > notes.txt this time", '', "$ printf 'hello\\n' > notes.txt", '✓ • 0ms', '', 'Created `notes.txt`.'].join(
        '\n',
      ),
    )
    const failed = shell('c2', 'false', { status: 'exited', exitCode: 2, stdout: 'out\n', stderr: 'err\n', durationMs: 1250 })
    assert.strictEqual(linesOf(base(failed, { raw: true, look }), 80), ['$ false', 'out', 'err', '✗ (2) • 1.25s'].join('\n'))
    // A clean exit with no length known draws no end line, as the Codex CLI does.
    const untimed = shell('c3', 'true', { status: 'exited', exitCode: 0, stdout: '', stderr: '' })
    assert.strictEqual(linesOf(base(untimed, { raw: true, look }), 80), '$ true')
    // Without the field the call stays its name, input and JSON result.
    assert.include(linesOf(base(failed, { raw: true }), 80), 'shell.run {"command":"false"}')
    assert.strictEqual(Look.commandDuration(125_000), '2m 05s')
  })

  it.effect('tui.transcript.raw sets raw mode and its state is in the snapshot', () =>
    Effect.gen(function* () {
      let current = base()
      const terminal = yield* TuiControl.make({
        model: () => current,
        commands: TuiControl.commands,
        dispatch: messages =>
          Effect.sync(() => {
            for (const message of messages) current = step(current, message, []).model
          }),
      })
      const paired = { _tag: 'agent' as const, name: 'tui-mcp' }
      const enabled = yield* terminal.run('tui.transcript.raw', { enabled: true }, paired)
      assert.isTrue(current.raw)
      assert.strictEqual(current.notice, 'Raw output mode on: transcript text is shown for clean terminal selection.')
      assert.deepStrictEqual(enabled.snapshot.islands['tui.transcript'], { raw: true })

      const disabled = yield* terminal.run('tui.transcript.raw', { enabled: false }, paired)
      assert.isFalse(current.raw)
      assert.strictEqual(current.notice, 'Raw output mode off: rich transcript rendering restored.')
      assert.deepStrictEqual(disabled.snapshot.islands['tui.transcript'], { raw: false })
    }),
  )
})
