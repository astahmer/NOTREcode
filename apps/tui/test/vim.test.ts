import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { Connection } from '@notrecode/sdk/client'
import type { Thread } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { makeInputDecoder } from '../src/input/keys.ts'
import { runCommand } from '../src/app/commands.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { TuiControl } from '../src/app/ui-control.ts'
import { initialVim } from '../src/app/vim.ts'
import { type Frame, view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'

/**
 * Vim mode in the TUI composer (`tui.composer.vim`, `/vim`): normal, insert and replace editing ported from Codex's
 * composer (`bottom_pane/textarea/vim*.rs`), driven through the same `step` update a key and the TUI MCP use. Every
 * test starts off by default and changes only what it names.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 5,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const base = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Vim in the composer')],
  selected: 't1',
  focus: 'composer',
  ...change,
})

const model = (text = '', caret = 0, change: Partial<Model> = {}): Model => ({
  ...base(change),
  vim: change.vim ?? initialVim(true),
  composer: { text, caret },
})

/** The TUI loop without a terminal: keys through the raw decoder, `step` and the view. */
const drive = (start: Model) => {
  let current = start
  let frame: Frame = view(current, darkTheme)
  const commands: Array<Command> = []
  const decode = makeInputDecoder()
  const send = (msg: Msg) => {
    const next = step(current, msg, frame.hits)
    current = next.model
    commands.push(...next.commands)
    frame = view(current, darkTheme)
  }
  const feed = (inputs: ReadonlyArray<Parameters<typeof decode>[0]>) => {
    for (const input of inputs) for (const event of decode(input)) send({ _tag: 'Input', event })
  }
  return {
    get model() {
      return current
    },
    get screen() {
      return Canvas.toPlainText(frame.screen)
    },
    commands,
    send,
    press: (...ids: ReadonlyArray<string>) => feed(ids.map(keyInput)),
    type: (text: string) => feed(Text.graphemes(text).map(charInput)),
  }
}

type Driven = ReturnType<typeof drive>

const vim = (text: string, caret: number, keys: (tui: Driven) => void): Driven => {
  const tui = drive(model(text, caret))
  keys(tui)
  return tui
}

describe('Vim mode off by default', () => {
  it('leaves today’s keys unchanged: letters type, Escape keeps the draft and vim stays off', () => {
    const tui = drive(base())
    assert.isFalse(tui.model.vim.enabled)
    assert.strictEqual(tui.model.vim.mode, 'insert')
    tui.type('hjkl')
    assert.strictEqual(tui.model.composer.text, 'hjkl', 'normal-mode letters stay letters')
    tui.press('escape')
    assert.strictEqual(tui.model.composer.text, 'hjkl', 'Esc in the composer keeps the draft')
    assert.isFalse(tui.model.vim.enabled)
  })

  it('reads tui.composer.vim at startup when asked', () => {
    const tui = drive(TuiModel.initial({ width: 80, height: 24, channel: 'local', vim: true }))
    assert.isTrue(tui.model.vim.enabled)
    assert.strictEqual(tui.model.vim.mode, 'normal')
    assert.include(tui.screen, 'NORMAL')
  })
})

describe('/vim and tui.composer.vim', () => {
  it.effect('`/vim` toggles the setting, writes config.set and shows the mode in the composer', () =>
    Effect.gen(function* () {
      const tui = drive(base())
      tui.type('/vim')
      tui.press('return')
      assert.isTrue(tui.model.vim.enabled)
      assert.strictEqual(tui.model.vim.mode, 'normal')
      assert.strictEqual(tui.model.notice, 'Vim mode enabled.')
      assert.include(tui.screen, 'NORMAL')
      const command = tui.commands.at(-1)
      assert.deepStrictEqual(command, { _tag: 'SetVimSetting', enabled: true, previous: false })

      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const connection: Connection = {
        channel: 'local',
        participant: Effect.die('unused'),
        invoke: () => Effect.die('unused'),
        stream: () => Stream.die('unused'),
        invokeEncoded: (operation, input) =>
          Effect.sync(() => {
            calls.push({ operation, input })
            return { saved: true }
          }),
        streamEncoded: () => Stream.die('unused'),
        close: Effect.void,
      }
      const answered: Array<Msg> = []
      if (command !== undefined) yield* runCommand(connection, command, msg => Effect.sync(() => void answered.push(msg)))
      assert.deepStrictEqual(calls, [{ operation: 'config.set', input: { key: 'tui.composer.vim', value: true } }])
      assert.deepStrictEqual(answered, [{ _tag: 'VimSet', enabled: true }])

      // Normal mode on an empty draft: `/` enters insert and types the slash, as in Codex, so `/vim` toggles off.
      tui.type('/vim')
      tui.press('return')
      assert.isFalse(tui.model.vim.enabled)
      assert.strictEqual(tui.model.notice, 'Vim mode disabled.')
      assert.deepStrictEqual(tui.commands.at(-1), { _tag: 'SetVimSetting', enabled: false, previous: true })
      assert.include(tui.screen, 'message · enter sends', 'no Vim label when off')
      assert.notInclude(tui.screen, 'NORMAL')
    }),
  )
})

describe('modes, Esc, Enter and the mode indicator', () => {
  it('starts in normal, i enters insert, Esc returns to normal, R replaces, and Enter sends from normal', () => {
    const tui = drive(model('abc', 1))
    assert.strictEqual(tui.model.vim.mode, 'normal')
    assert.include(tui.screen, 'NORMAL')
    tui.type('i')
    assert.strictEqual(tui.model.vim.mode, 'insert')
    assert.include(tui.screen, 'INSERT')
    tui.type('X')
    assert.strictEqual(tui.model.composer.text, 'aXbc')
    assert.strictEqual(tui.model.composer.caret, 2)
    tui.press('escape')
    assert.strictEqual(tui.model.vim.mode, 'normal')
    assert.strictEqual(tui.model.composer.caret, 1, 'leaving insert lands on the inserted character')
    assert.include(tui.screen, 'NORMAL')

    tui.type('R')
    assert.strictEqual(tui.model.vim.mode, 'replace')
    assert.include(tui.screen, 'REPLACE')
    tui.type('Y')
    assert.strictEqual(tui.model.composer.text, 'aYbc')
    tui.press('escape')
    assert.strictEqual(tui.model.vim.mode, 'normal')

    tui.type('A')
    tui.type('!')
    tui.press('escape')
    assert.strictEqual(tui.model.composer.text, 'aYbc!')
    tui.press('return')
    const sent = tui.commands.filter(command => command._tag === 'SendAndRun')
    assert.deepStrictEqual(sent, [{ _tag: 'SendAndRun', thread: 't1', text: 'aYbc!', agent: null, model: null }])
    assert.strictEqual(tui.model.composer.text, '')
    assert.strictEqual(tui.model.vim.mode, 'insert', 'a submission resets to text entry, as Codex does')
  })

  it('Enter in normal mode sends the draft', () => {
    const tui = drive(model('ship it', 0))
    assert.strictEqual(tui.model.vim.mode, 'normal')
    tui.press('return')
    assert.deepStrictEqual(
      tui.commands.filter(command => command._tag === 'SendAndRun'),
      [{ _tag: 'SendAndRun', thread: 't1', text: 'ship it', agent: null, model: null }],
    )
  })
})

describe('normal-mode motions', () => {
  it('h l arrows, counts, 0 $ and j k move the caret on grapheme boundaries', () => {
    const left = vim('abc', 2, tui => tui.type('h'))
    assert.strictEqual(left.model.composer.caret, 1)
    const right = vim('abc', 1, tui => tui.type('l'))
    assert.strictEqual(right.model.composer.caret, 2)
    assert.strictEqual(vim('abc', 0, tui => tui.type('h')).model.composer.caret, 0)
    assert.strictEqual(vim('abc', 2, tui => tui.type('l')).model.composer.caret, 2)
    assert.strictEqual(vim('abcdef', 0, tui => tui.type('2l')).model.composer.caret, 2)
    assert.strictEqual(vim('abc', 0, tui => tui.type('10l')).model.composer.caret, 2)
    assert.strictEqual(vim('abc', 2, tui => tui.press('left')).model.composer.caret, 1)
    assert.strictEqual(vim('abc', 1, tui => tui.press('right')).model.composer.caret, 2)
    assert.strictEqual(vim('abc', 0, tui => tui.type('$')).model.composer.caret, 2)
    assert.strictEqual(vim('ab\ncd', 1, tui => tui.type('0')).model.composer.caret, 0)
    const down = vim('ab\ncd\nef', 1, tui => tui.press('down'))
    assert.strictEqual(down.model.composer.caret, 4, 'j lands on the same grapheme column')
    const downTwice = vim('ab\ncd\nef', 1, tui => tui.type('jj'))
    assert.strictEqual(downTwice.model.composer.caret, 7)
    assert.strictEqual(vim('ab\ncd\nef', 7, tui => tui.type('k')).model.composer.caret, 4)
    assert.strictEqual(vim('ab\ncd\nef', 4, tui => tui.press('up')).model.composer.caret, 1)
    assert.strictEqual(vim('ab\ncd', 4, tui => tui.type('0')).model.composer.caret, 3)
    assert.strictEqual(vim('ab\ncd', 3, tui => tui.type('$')).model.composer.caret, 4)
  })

  it('w b e with counts, G and gg jump to words and buffer ends', () => {
    assert.strictEqual(vim('one two three four', 0, tui => tui.type('w')).model.composer.caret, 4)
    assert.strictEqual(vim('one two three four', 0, tui => tui.type('2w')).model.composer.caret, 8)
    assert.strictEqual(vim('one two three four', 0, tui => tui.type('3w2b')).model.composer.caret, 4)
    assert.strictEqual(vim('one two three four', 14, tui => tui.type('b')).model.composer.caret, 8)
    assert.strictEqual(vim('one two three', 0, tui => tui.type('e')).model.composer.caret, 2)
    assert.strictEqual(vim('one two three four', 0, tui => tui.type('3e')).model.composer.caret, 12)
    assert.strictEqual(vim('one two', 0, tui => tui.type('2e')).model.composer.caret, 6)
    const text = '  first\n  second\n  third'
    const bottom = '  first\n  second\n  '
    assert.strictEqual(vim(text, 2, tui => tui.type('G')).model.composer.caret, bottom.length)
    assert.strictEqual(vim(text, bottom.length + 4, tui => tui.type('gg')).model.composer.caret, 2)
  })

  it('f F t T find a character on the line, before, and stop just off it', () => {
    const text = 'alpha beta\nbeta'
    assert.strictEqual(vim(text, 0, tui => tui.type('fb')).model.composer.caret, 6)
    assert.strictEqual(vim(text, 6, tui => tui.type('Fa')).model.composer.caret, 4)
    assert.strictEqual(vim(text, 4, tui => tui.type('fz')).model.composer.caret, 4, 'no match stays put')
    assert.strictEqual(vim('abcrdef', 0, tui => tui.type('tr')).model.composer.caret, 2)
    assert.strictEqual(vim('abcrdef', 3, tui => tui.type('Tb')).model.composer.caret, 2)
    assert.strictEqual(vim('abcrdef', 6, tui => tui.type('Fb')).model.composer.caret, 1)
  })

  it('/ and ? search the draft, n and N walk the matches', () => {
    const text = 'a b c b d b'
    const forward = vim(text, 0, tui => {
      tui.type('/b')
      tui.press('return')
    })
    assert.strictEqual(forward.model.composer.caret, 2)
    const walked = vim(text, 0, tui => {
      tui.type('/b')
      tui.press('return')
      tui.type('n')
    })
    assert.strictEqual(walked.model.composer.caret, 6)
    const back = vim(text, 0, tui => {
      tui.type('/b')
      tui.press('return')
      tui.type('nnN')
    })
    assert.strictEqual(back.model.composer.caret, 6)
    const backward = vim(text, 0, tui => {
      tui.type('?b')
      tui.press('return')
    })
    assert.strictEqual(backward.model.composer.caret, 10, 'backward wraps to the last match')
    const searching = vim(text, 0, tui => tui.type('/c'))
    assert.include(searching.screen, 'NORMAL /c', 'the query is drawn while it is typed')
    const cancelled = vim(text, 4, tui => {
      tui.type('/b')
      tui.press('escape')
    })
    assert.strictEqual(cancelled.model.composer.caret, 4, 'Esc cancels the query')
    assert.strictEqual(cancelled.model.vim.mode, 'normal')
  })
})

describe('normal-mode edits', () => {
  it('inserts with i a A I o O, and leaves insert with Esc', () => {
    const i = vim('one', 0, tui => {
      tui.type('iX')
      tui.press('escape')
    })
    assert.strictEqual(i.model.composer.text, 'Xone')
    assert.strictEqual(i.model.composer.caret, 0)

    const a = vim('one', 0, tui => {
      tui.type('aX')
      tui.press('escape')
    })
    assert.strictEqual(a.model.composer.text, 'oXne')
    assert.strictEqual(a.model.composer.caret, 1)

    const A = vim('one', 0, tui => {
      tui.type('AX')
      tui.press('escape')
    })
    assert.strictEqual(A.model.composer.text, 'oneX')
    assert.strictEqual(A.model.composer.caret, 3)

    const I = vim('  one', 4, tui => {
      tui.type('IX')
      tui.press('escape')
    })
    assert.strictEqual(I.model.composer.text, '  Xone')
    assert.strictEqual(I.model.composer.caret, 2)

    const o = vim('ab', 0, tui => {
      tui.type('ocd')
      tui.press('escape')
    })
    assert.strictEqual(o.model.composer.text, 'ab\ncd')
    assert.strictEqual(o.model.composer.caret, 4)

    const O = vim('ab', 0, tui => {
      tui.type('Ocd')
      tui.press('escape')
    })
    assert.strictEqual(O.model.composer.text, 'cd\nab')
    assert.strictEqual(O.model.composer.caret, 1)
  })

  it('x X s S D C r ~ edit characters and lines', () => {
    assert.strictEqual(vim('abcd', 1, tui => tui.type('x')).model.composer.text, 'acd')
    assert.strictEqual(vim('abcd', 1, tui => tui.type('2x')).model.composer.text, 'ad')
    assert.strictEqual(vim('abc', 2, tui => tui.type('X')).model.composer.text, 'ac')
    const s = vim('abc', 1, tui => {
      tui.type('sX')
      tui.press('escape')
    })
    assert.strictEqual(s.model.composer.text, 'aXc')
    assert.strictEqual(s.model.composer.caret, 1)
    assert.strictEqual(vim('hello world', 6, tui => tui.type('D')).model.composer.text, 'hello ')
    const C = vim('hello', 2, tui => {
      tui.type('CX')
      tui.press('escape')
    })
    assert.strictEqual(C.model.composer.text, 'heX')
    assert.strictEqual(C.model.composer.caret, 2)
    const S = vim('first\nsecond\nthird', 8, tui => {
      tui.type('SX')
      tui.press('escape')
    })
    assert.strictEqual(S.model.composer.text, 'first\nX\nthird')
    assert.strictEqual(S.model.composer.caret, 6)
    assert.strictEqual(vim('abc', 1, tui => tui.type('rZ')).model.composer.text, 'aZc')
    assert.strictEqual(vim('abc', 1, tui => tui.type('rZ')).model.composer.caret, 1)
    const toggled = vim('a1! Bz', 0, tui => tui.type('5~'))
    assert.strictEqual(toggled.model.composer.text, 'A1! bz')
    assert.strictEqual(toggled.model.composer.caret, 5)
    assert.strictEqual(vim('\nnext', 0, tui => tui.type('~')).model.composer.text, '\nnext')
  })

  it('operators d c y work with motions, counts, find and characters', () => {
    assert.strictEqual(vim('alpha beta', 0, tui => tui.type('dw')).model.composer.text, 'beta')
    assert.strictEqual(vim('one two three four', 0, tui => tui.type('d2w')).model.composer.text, 'three four')
    assert.strictEqual(vim('one two three four five six seven', 0, tui => tui.type('2d3w')).model.composer.text, 'seven')
    assert.strictEqual(vim('a b c', 4, tui => tui.type('db')).model.composer.text, 'a c')
    assert.strictEqual(vim('abc', 0, tui => tui.type('d$')).model.composer.text, '')
    assert.strictEqual(vim('ab\ncd', 1, tui => tui.type('d0')).model.composer.text, 'b\ncd')
    assert.strictEqual(vim('abc\ndef', 2, tui => tui.type('D')).model.composer.text, 'ab\ndef')
    const cw = vim('hello world\nnext', 0, tui => {
      tui.type('cwX')
      tui.press('escape')
    })
    assert.strictEqual(cw.model.composer.text, 'X world\nnext')
    const cc = vim('first\nsecond\nthird', 8, tui => {
      tui.type('ccX')
      tui.press('escape')
    })
    assert.strictEqual(cc.model.composer.text, 'first\nX\nthird')
    assert.strictEqual(vim('first\nsecond\nthird', 6, tui => tui.type('dd')).model.composer.text, 'first\nthird')
    assert.strictEqual(vim('a\nb\nc\nd', 0, tui => tui.type('2dd')).model.composer.text, 'c\nd')
    assert.strictEqual(vim('a\nb\nc\nd', 2, tui => tui.type('dG')).model.composer.text, 'a\n')
    assert.strictEqual(vim('first\nsecond\nthird', 6, tui => tui.type('dgg')).model.composer.text, 'third')
    assert.strictEqual(vim('abcrdef', 0, tui => tui.type('dfr')).model.composer.text, 'def')
    assert.strictEqual(vim('abcrdef', 0, tui => tui.type('dtr')).model.composer.text, 'rdef')
    const changeFind = vim('abcrdef', 0, tui => {
      tui.type('ctrX')
      tui.press('escape')
    })
    assert.strictEqual(changeFind.model.composer.text, 'Xrdef')
    // A failed operator keeps the draft and mode.
    assert.strictEqual(vim('abc', 1, tui => tui.type('dfz')).model.composer.text, 'abc')
    assert.strictEqual(vim('abc', 1, tui => tui.type('dfz')).model.vim.mode, 'normal')
    const cancelled = vim('alpha beta', 0, tui => {
      tui.type('d')
      tui.press('escape')
      tui.type('w')
    })
    assert.strictEqual(cancelled.model.composer.text, 'alpha beta')
    assert.strictEqual(cancelled.model.vim.pending, null)
  })

  it('text objects iw aw iW aW and delimiters, with d c y', () => {
    assert.strictEqual(vim('alpha beta', 1, tui => tui.type('diw')).model.composer.text, ' beta')
    assert.strictEqual(vim('alpha beta', 1, tui => tui.type('daw')).model.composer.text, 'beta')
    assert.strictEqual(vim('foo-bar baz', 0, tui => tui.type('diw')).model.composer.text, '-bar baz')
    assert.strictEqual(vim('foo-bar baz', 0, tui => tui.type('diW')).model.composer.text, ' baz')
    assert.strictEqual(vim('hello "world"', 8, tui => tui.type('di"')).model.composer.text, 'hello ""')
    assert.strictEqual(vim('hello "world"', 8, tui => tui.type('da"')).model.composer.text, 'hello ')
    const changeQuote = vim('hello "world"', 8, tui => {
      tui.type('ci"X')
      tui.press('escape')
    })
    assert.strictEqual(changeQuote.model.composer.text, 'hello "X"')
    assert.strictEqual(vim('f(a(b)c)', 4, tui => tui.type('di(')).model.composer.text, 'f(a()c)')
    assert.strictEqual(vim('f(a(b)c)', 4, tui => tui.type('da(')).model.composer.text, 'f(ac)')
    assert.strictEqual(vim('[one] {two} `three`', 2, tui => tui.type('di[')).model.composer.text, '[] {two} `three`')
    assert.strictEqual(vim('[one] {two} `three`', 8, tui => tui.type('di{')).model.composer.text, '[one] {} `three`')
    assert.strictEqual(vim('[one] {two} `three`', 16, tui => tui.type('di`')).model.composer.text, '[one] {two} ``')
    assert.strictEqual(vim("a 'b' c", 3, tui => tui.type("di'")).model.composer.text, "a '' c")
    const yanked = vim('alpha beta', 1, tui => tui.type('yiw'))
    assert.strictEqual(yanked.model.composer.text, 'alpha beta', 'yank never edits')
  })

  it('registers p P, linewise dd yy Y, and counts', () => {
    const line = vim('a\nb\nc', 0, tui => tui.type('ddp'))
    assert.strictEqual(line.model.composer.text, 'b\na\nc')
    assert.strictEqual(line.model.composer.caret, 2)
    assert.strictEqual(vim('testing', 0, tui => tui.type('ddp')).model.composer.text, 'testing')
    assert.strictEqual(vim('testing', 0, tui => tui.type('ddP')).model.composer.text, 'testing')
    assert.strictEqual(vim('  thing', 0, tui => tui.type('yyP')).model.composer.text, '  thing\n  thing')
    const charwise = vim('abc', 1, tui => tui.type('y$P'))
    assert.strictEqual(charwise.model.composer.text, 'abcbc')
    assert.strictEqual(charwise.model.composer.caret, 2)
    assert.strictEqual(vim('abc', 1, tui => tui.type('y$p')).model.composer.text, 'abbcc')
    assert.strictEqual(vim('abc', 1, tui => tui.type('y$p')).model.composer.caret, 4)
    const yankedLines = vim('a\nb\nc', 0, tui => tui.type('2yy'))
    assert.deepStrictEqual(yankedLines.model.vim.register, { text: 'a\nb\n', linewise: true })
    const yLine = vim('a\nb\nc', 0, tui => tui.type('Y'))
    assert.deepStrictEqual(yLine.model.vim.register, { text: 'a\n', linewise: true })
  })

  it('search as an operator, undo/redo and dot repeat', () => {
    assert.strictEqual(
      vim('a b c b d b', 0, tui => {
        tui.type('d/b')
        tui.press('return')
      }).model.composer.text,
      'b c b d b',
    )
    const searched = vim('abc\nxyz', 1, tui => {
      tui.type('d/xyz')
      tui.press('return')
    })
    assert.strictEqual(searched.model.composer.text, 'a\nxyz')

    const undone = vim('abc', 0, tui => tui.type('x'))
    assert.strictEqual(undone.model.composer.text, 'bc')
    const afterUndo = vim('abc', 0, tui => tui.type('xu'))
    assert.strictEqual(afterUndo.model.composer.text, 'abc')
    const afterRedo = vim('abc', 0, tui => tui.type('xu'))
    afterRedo.press('ctrl+r')
    assert.strictEqual(afterRedo.model.composer.text, 'bc')

    const dotted = vim('alpha beta gamma', 0, tui => tui.type('dw.'))
    assert.strictEqual(dotted.model.composer.text, 'gamma')
    assert.strictEqual(dotted.model.vim.mode, 'normal')
    const changed = vim('one two three', 0, tui => {
      tui.type('cwX')
      tui.press('escape')
      tui.type('w.')
    })
    assert.strictEqual(changed.model.composer.text, 'X X three')
    assert.strictEqual(changed.model.vim.mode, 'normal')
  })
})

describe('replace mode', () => {
  it('R overwrites graphemes, appends at line end and Backspace restores', () => {
    const typed = vim('a👩‍💻c\nnext', 1, tui => {
      tui.type('RXY!')
      tui.press('escape')
    })
    assert.strictEqual(typed.model.composer.text, 'aXY!\nnext')
    assert.strictEqual(typed.model.composer.caret, 3)
    assert.strictEqual(typed.model.vim.mode, 'normal')

    const restored = vim('a👩‍💻', 0, tui => {
      tui.type('RXYZ')
      tui.press('backspace', 'backspace', 'backspace')
    })
    assert.strictEqual(restored.model.composer.text, 'a👩‍💻')
    assert.strictEqual(restored.model.composer.caret, 0)
    assert.strictEqual(restored.model.vim.mode, 'replace')
  })
})

describe('the TUI MCP drives Vim through commands', () => {
  it.effect('tui.composer.vim sets the mode, its state is in the snapshot, and tui.composer.type types through it', () =>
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
      const enabled = yield* terminal.run('tui.composer.vim', { enabled: true }, paired)
      assert.deepStrictEqual(enabled.snapshot.islands['tui.vim'], { enabled: true, mode: 'normal', pending: null, count: 0 })
      assert.isTrue(current.vim.enabled)

      const typed = yield* terminal.run('tui.composer.type', { text: 'ihello' }, paired)
      assert.strictEqual(current.composer.text, 'hello')
      assert.deepStrictEqual(typed.snapshot.islands['tui.vim'], { enabled: true, mode: 'insert', pending: null, count: 0 })

      current = { ...current, vim: initialVim(true), composer: { text: 'alpha beta', caret: 0 } }
      yield* terminal.run('tui.composer.type', { text: 'dw' }, paired)
      assert.strictEqual(current.composer.text, 'beta', 'normal-mode keys run through the same command')

      const disabled = yield* terminal.run('tui.composer.vim', { enabled: false }, paired)
      assert.isFalse(current.vim.enabled)
      assert.deepStrictEqual(disabled.snapshot.islands['tui.vim'], { enabled: false, mode: 'insert', pending: null, count: 0 })
    }),
  )
})

describe('recorded TUI output', () => {
  it.effect('draws the mode indicator and pending search in 80x24 frames', () =>
    Effect.gen(function* () {
      const normal = drive(model('alpha beta\ngamma delta', 0))
      const normalFrame = normal.screen
      assert.include(normalFrame, 'NORMAL')

      const insert = drive(model('alpha', 0))
      insert.type('i')
      const insertFrame = insert.screen
      assert.include(insertFrame, 'INSERT')

      const replace = drive(model('alpha', 0))
      replace.type('R')
      const replaceFrame = replace.screen
      assert.include(replaceFrame, 'REPLACE')

      const search = drive(model('alpha beta', 0))
      search.type('/bet')
      const searchFrame = search.screen
      assert.include(searchFrame, 'NORMAL /bet')

      if (process.env['NOTRECODE_SCREENSHOTS'] === '1') {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.join(import.meta.dirname, '..', 'artifacts', 'vim-mode')
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* fs.writeFileString(path.join(directory, 'normal-80x24.txt'), `${normalFrame}\n`)
        yield* fs.writeFileString(path.join(directory, 'insert-80x24.txt'), `${insertFrame}\n`)
        yield* fs.writeFileString(path.join(directory, 'replace-80x24.txt'), `${replaceFrame}\n`)
        yield* fs.writeFileString(path.join(directory, 'search-80x24.txt'), `${searchFrame}\n`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
