import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { SceneKernel } from '@notrecode/cli-plugin/testing/scenes/kernel'
import type { Message, Thread } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import { sceneConnection } from '../sandbox/connection.ts'
import type { Model } from '../src/app/model.ts'
import { TuiModel } from '../src/app/model.ts'
import { makeRawDecoder } from '../src/input/raw.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeRawDriver, makeTestTerminal } from './harness.ts'

/**
 * Raw keyboard and mouse bytes through the TUI's own decoder, `step` and view (no terminal): the kitty keyboard
 * protocol, xterm modifyOtherKeys, the legacy sequences, clicks and the composer's editing keys.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string, updatedAt: number): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const message = (seq: number, text: string): Message => ({
  id: `m${seq}`,
  thread: 't1',
  seq,
  parts: [{ _tag: 'Text', text }],
  author: human,
  onBehalfOf: null,
  correlationId: 'c',
  at: 0,
})

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  selected: 't1',
  messages: [message(1, 'Why does the watcher test flake?')],
  ...change,
})

const withComposer = (text: string, caret = text.length, change: Partial<Model> = {}) => base({ composer: { text, caret }, ...change })

const ids = (bytes: string) =>
  makeRawDecoder()
    .push(bytes)
    .map(event => (event._tag === 'Key' ? event.key.id : event._tag))

describe('raw terminal input', () => {
  it('a click report focuses the panel under the pointer and selects the clicked row', () => {
    const tui = makeRawDriver(base())
    const timeline = tui.find('Why does the watcher')
    tui.bytes(`\u001b[<0;${timeline.x + 1};${timeline.y + 1}M`)
    assert.strictEqual(tui.model.focus, 'timeline')
    assert.strictEqual(tui.model.timeline.selected, 0)
    const row = tui.find('Port the inbox')
    tui.bytes(`\u001b[<0;${row.x + 1};${row.y + 1}M`)
    assert.strictEqual(tui.model.selected, 't2')
    assert.strictEqual(tui.model.focus, 'sidebar')
  })

  it('decodes the kitty keyboard protocol, modifyOtherKeys and the legacy sequences', () => {
    assert.deepStrictEqual(ids('\u001b[97;5u'), ['ctrl+a'], 'kitty ctrl+a')
    assert.deepStrictEqual(ids('\u001b[1;5D'), ['ctrl+left'], 'xterm ctrl+left')
    assert.deepStrictEqual(ids('\u001b[1;3D'), ['meta+left'], 'xterm alt+left')
    assert.deepStrictEqual(ids('\u001b[1;2D'), ['shift+left'], 'xterm shift+left')
    assert.deepStrictEqual(ids('\u001b[1;6C'), ['ctrl+shift+right'], 'ctrl+shift+right')
    assert.deepStrictEqual(ids('\u001b[1;9D'), ['super+left'], 'cmd+left (super)')
    assert.deepStrictEqual(ids('\u001b[27;5;97~'), ['ctrl+a'], 'modifyOtherKeys ctrl+a')
    assert.deepStrictEqual(ids('\u001b[27;6;67~'), ['ctrl+shift+c'], 'modifyOtherKeys ctrl+shift+c')
    assert.deepStrictEqual(ids('\u001b[127;5u'), ['ctrl+backspace'], 'kitty ctrl+backspace')
    assert.deepStrictEqual(ids('\u001b\u007f'), ['meta+backspace'], 'legacy alt+backspace')
    assert.deepStrictEqual(ids('\u001b[H'), ['home'], 'legacy home')
    assert.deepStrictEqual(ids('\u001b[4~'), ['end'], 'legacy end')
    assert.deepStrictEqual(ids('\u0008'), ['ctrl+backspace'], 'legacy ctrl+backspace byte')
    assert.deepStrictEqual(ids('\u0015'), ['ctrl+u'], 'legacy ctrl+u')
  })

  it('moves by word with ctrl/alt+arrows and by line with cmd+arrows', () => {
    const tui = makeRawDriver(withComposer('alpha beta gamma'))
    tui.bytes('\u001b[1;5D')
    assert.strictEqual(tui.model.composer.caret, 11, 'ctrl+left starts gamma')
    tui.bytes('\u001b[1;3D')
    assert.strictEqual(tui.model.composer.caret, 6, 'alt+left starts beta')
    tui.bytes('\u001b[1;9D')
    assert.strictEqual(tui.model.composer.caret, 0, 'cmd+left starts the line')
    tui.bytes('\u001b[1;9C')
    assert.strictEqual(tui.model.composer.caret, 16, 'cmd+right ends the line')
  })

  it('moves by word on terminals that send Esc b/f, and deletes forward with Alt+D', () => {
    const tui = makeRawDriver(withComposer('alpha beta gamma'))
    tui.bytes('\u001bb\u001bb')
    assert.strictEqual(tui.model.composer.caret, 6)
    tui.bytes('\u001bf')
    assert.strictEqual(tui.model.composer.caret, 10)
    tui.bytes('\u001bd')
    assert.strictEqual(tui.model.composer.text, 'alpha beta')
  })

  it('edits across lines with Ctrl+J and Shift+Up, and recognizes legacy rxvt arrows', () => {
    assert.deepStrictEqual(ids('\u001bOd\u001b[d'), ['ctrl+left', 'shift+left'])
    const tui = makeRawDriver(withComposer('one'))
    tui.bytes('\u000atwo\u001b[1;2A')
    assert.deepStrictEqual(tui.model.composer, { text: 'one\ntwo', caret: 3, anchor: 7 })
  })

  it('deletes a word with ctrl/alt+backspace and ctrl+w', () => {
    for (const bytes of ['\u001b[127;5u', '\u001b\u007f', '\u0017']) {
      const tui = makeRawDriver(withComposer('alpha beta'))
      tui.bytes(bytes)
      assert.strictEqual(tui.model.composer.text, 'alpha ', `${JSON.stringify(bytes)} deletes beta`)
      assert.strictEqual(tui.model.composer.caret, 6)
    }
  })

  it('honors home/end, ctrl+a/e, ctrl+u and ctrl+k', () => {
    const tui = makeRawDriver(withComposer('one line'))
    tui.bytes('\u001b[H')
    assert.strictEqual(tui.model.composer.caret, 0, 'home')
    tui.bytes('\u001b[4~')
    assert.strictEqual(tui.model.composer.caret, 8, 'end')
    tui.bytes('\u0001')
    assert.strictEqual(tui.model.composer.caret, 0, 'ctrl+a')
    tui.bytes('\u0005')
    assert.strictEqual(tui.model.composer.caret, 8, 'ctrl+e')
    tui.bytes('\u001b[1;5D')
    assert.strictEqual(tui.model.composer.caret, 4, 'on a word start')
    tui.bytes('\u000b')
    assert.strictEqual(tui.model.composer.text, 'one ', 'ctrl+k deletes to the line end')
    tui.bytes('\u0015')
    assert.strictEqual(tui.model.composer.text, '', 'ctrl+u deletes to the line start')
  })

  it('a shift selection is extended by shift+arrows and replaced by typing', () => {
    const tui = makeRawDriver(withComposer('alpha beta'))
    for (let index = 0; index < 4; index++) tui.bytes('\u001b[1;2D')
    assert.strictEqual(tui.model.composer.text, 'alpha beta', 'selection does not edit')
    assert.strictEqual(tui.model.composer.caret, 6)
    assert.strictEqual(tui.model.composer.anchor, 10)
    tui.bytes('gamma')
    assert.strictEqual(tui.model.composer.text, 'alpha gamma')
    assert.strictEqual(tui.model.composer.caret, 11)
    assert.isUndefined(tui.model.composer.anchor, 'typing replaces the selection')
  })

  it('shift+ctrl+arrows extend by a word, which typing also replaces', () => {
    const tui = makeRawDriver(withComposer('alpha beta gamma'))
    tui.bytes('\u001b[1;6D')
    assert.strictEqual(tui.model.composer.caret, 11)
    assert.strictEqual(tui.model.composer.anchor, 16)
    tui.bytes('\u001b[1;2D')
    assert.strictEqual(tui.model.composer.caret, 10, 'shift+left extends one more cell')
    tui.bytes('x')
    assert.strictEqual(tui.model.composer.text, 'alpha betax')
  })

  it('decodes a split SGR drag and selects editable composer text from the clicked caret', () => {
    const tui = makeRawDriver(withComposer('alpha 界beta'))
    const line = tui.find('alpha 界beta')
    const x = line.x + 1
    const y = line.y + 1
    tui.bytes(`\u001b[<0;${x + 6};${y}M`)
    assert.strictEqual(tui.model.composer.caret, 6)
    tui.bytes('\u001b[<32;')
    tui.bytes(`${x + 10};${y}M`)
    assert.strictEqual(tui.model.composer.anchor, 6)
    assert.strictEqual(tui.model.composer.caret, 9)
    tui.bytes(`\u001b[<0;${x + 12};${y}m`)
    assert.deepStrictEqual(tui.copies, ['界beta'])
    tui.bytes('x')
    assert.strictEqual(tui.model.composer.text, 'alpha x')
  })

  it('maps a reverse drag from the wrapped row back to the draft without inserting a newline', () => {
    const text = `${'a'.repeat(46)}   repeated word`
    const tui = makeRawDriver(withComposer(text))
    const first = tui.find('aaaaaaaa')
    const last = tui.find('repeated word')
    assert.isAbove(last.y, first.y)
    tui.bytes(`\u001b[<0;${last.x + 9};${last.y + 1}M`)
    tui.bytes(`\u001b[<0;${first.x + 44};${first.y + 1}m`)
    assert.deepStrictEqual(tui.copies, [text.slice(43, 57)])
  })

  it('copies through the transcript release cell even when no motion arrived, but ignores orphan and right-button reports', () => {
    const tui = makeRawDriver(base({ messages: [message(1, 'Alpha beta gamma delta')] }))
    const { x, y } = tui.find('Alpha beta gamma delta')
    tui.bytes(`\u001b[<2;${x + 1};${y + 1}M\u001b[<34;${x + 5};${y + 1}M\u001b[<2;${x + 5};${y + 1}m`)
    assert.strictEqual(tui.model.selection, null)
    tui.bytes(`\u001b[<0;${x + 1};${y + 1}M\u001b[<0;${x + 5};${y + 1}m`)
    assert.deepStrictEqual(tui.copies, ['Alpha'])
    tui.bytes(`\u001b[<32;${x + 10};${y + 1}M\u001b[<0;${x + 10};${y + 1}m`)
    assert.deepStrictEqual(tui.copies, ['Alpha'])
    assert.strictEqual(tui.model.selection?.head.x, x + 4)
  })

  it('a drag selects transcript text and copies it on release; a click copies nothing', () => {
    const tui = makeRawDriver(base({ messages: [message(1, 'Alpha beta gamma delta')] }))
    const line = tui.find('Alpha beta gamma delta')
    tui.bytes(`\u001b[<0;${line.x + 1};${line.y + 1}M`)
    tui.bytes(`\u001b[<0;${line.x + 1};${line.y + 1}m`)
    assert.deepStrictEqual(tui.copies, [], 'a click starts a selection but copies nothing')
    tui.bytes(`\u001b[<0;${line.x + 1};${line.y + 1}M`)
    tui.bytes(`\u001b[<32;${line.x + 10};${line.y + 1}M`)
    tui.bytes(`\u001b[<0;${line.x + 10};${line.y + 1}m`)
    assert.deepStrictEqual(tui.copies, ['Alpha beta'])
    assert.isNotNull(tui.model.selection, 'the selection stays highlighted after the copy')
  })

  it('ctrl+c and cmd+c copy the current selection instead of interrupting', () => {
    const tui = makeRawDriver(base({ messages: [message(1, 'Alpha beta gamma delta')] }))
    const line = tui.find('Alpha beta gamma delta')
    tui.bytes(`\u001b[<0;${line.x + 1};${line.y + 1}M`)
    tui.bytes(`\u001b[<32;${line.x + 10};${line.y + 1}M`)
    tui.bytes(`\u001b[<0;${line.x + 10};${line.y + 1}m`)
    tui.bytes('\u0003')
    assert.deepStrictEqual(tui.copies, ['Alpha beta', 'Alpha beta'])
    tui.bytes('\u001b[99;9u')
    assert.deepStrictEqual(tui.copies, ['Alpha beta', 'Alpha beta', 'Alpha beta'])
    tui.bytes('\u001b')
    assert.isNull(tui.model.selection, 'esc clears the selection')
  })

  it('shows the drag selection on the transcript (80x24 snapshot)', () =>
    expect(
      (() => {
        const tui = makeRawDriver(base({ messages: [message(1, 'Alpha beta gamma delta')] }))
        const line = tui.find('Alpha beta gamma delta')
        tui.bytes(`\u001b[<0;${line.x + 1};${line.y + 1}M`)
        tui.bytes(`\u001b[<32;${line.x + 10};${line.y + 1}M`)
        tui.bytes(`\u001b[<0;${line.x + 10};${line.y + 1}m`)
        return tui.screen
      })(),
    ).toMatchFileSnapshot('./__screens__/selection-copied-80x24.txt'))

  it('shows the shift selection in the composer (80x24 snapshot)', () =>
    expect(
      (() => {
        const tui = makeRawDriver(withComposer('alpha beta'))
        for (let index = 0; index < 4; index++) tui.bytes('\u001b[1;2D')
        return tui.screen
      })(),
    ).toMatchFileSnapshot('./__screens__/composer-selection-80x24.txt'))
})

describe('the raw stdin path', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'opens a seeded thread by a raw click and copies a drag with OSC 52',
      () =>
        Effect.gen(function* () {
          // One thread of one message, answered from fixtures: no agent runs, so no notice moves the rows under the drag.
          const seeded = thread('t1', 'Select me', 5)
          const kernel = yield* SceneKernel.make({
            scene: 'raw-stdin',
            fixtures: [
              { operation: 'threads.watch', reply: { ok: true, output: { _tag: 'Snapshot', threads: [seeded] } } },
              {
                operation: 'messages.watch',
                reply: { ok: true, output: { _tag: 'Snapshot', thread: 't1', messages: [message(1, 'Alpha beta gamma')], cursor: 1 } },
              },
            ],
          })
          const connection = sceneConnection({ kernel })
          const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
          const frames = yield* makeFrames
          const copied = yield* Deferred.make<string>()
          const tui = yield* runTui({
            connection,
            color: 'none',
            input: Stream.fromQueue(term.rawInput),
            onFrame: frames.onFrame,
            onCopy: text => Deferred.succeed(copied, text),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
          yield* frames.until(seen => seen.model.connection === 'ready' && seen.text.includes('Select me'))
          const list = yield* frames.latest
          const listRows = (list?.text ?? '').split('\n')
          const listY = listRows.findIndex(row => row.includes('Select me'))
          const listX = (listRows[listY] ?? '').indexOf('Select me')
          yield* term.bytes(`\u001b[<0;${listX + 1};${listY + 1}M`)
          yield* term.bytes(`\u001b[<0;${listX + 1};${listY + 1}m`)
          const shown = yield* frames.until(seen => seen.model.selected === seeded.id && seen.text.includes('Alpha beta gamma'))
          assert.include(term.output[0] ?? '', '\u001b[>1u', 'the kitty protocol is requested')
          const rows = shown.text.split('\n')
          const y = rows.findIndex(row => row.includes('Alpha beta gamma'))
          const x = (rows[y] ?? '').indexOf('Alpha beta gamma')
          yield* term.bytes(`\u001b[<0;${x + 1};${y + 1}M`)
          yield* term.bytes(`\u001b[<32;${x + 10};${y + 1}M`)
          yield* term.bytes(`\u001b[<0;${x + 10};${y + 1}m`)
          assert.strictEqual(yield* Deferred.await(copied), 'Alpha beta')
          assert.include(term.output.join(''), `\u001b]52;c;${btoa('Alpha beta')}\u0007`, 'the release copies with OSC 52')
          yield* term.bytes('\tDRAFT beta')
          const draft = yield* frames.until(seen => seen.model.composer.text === 'DRAFT beta')
          const draftRows = draft.text.split('\n')
          const draftY = draftRows.findIndex(row => row.includes('DRAFT beta'))
          const draftX = (draftRows[draftY] ?? '').indexOf('DRAFT beta')
          yield* term.bytes(`\u001b[<0;${draftX + 1};${draftY + 1}M\u001b[<0;${draftX + 6};${draftY + 1}m`)
          yield* frames.until(seen => seen.model.composer.anchor === 0 && seen.model.composer.caret === 5 && seen.model.pointerDrag === null)
          assert.include(term.output.join(''), `\u001b]52;c;${btoa('DRAFT')}\u0007`, 'draft selection also reaches the OSC 52 writer')
          yield* term.bytes('\u0011')
          yield* Fiber.join(tui)
        }).pipe(Effect.scoped),
      15_000,
    )
  })
})
