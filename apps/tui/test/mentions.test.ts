import { assert, describe, expect, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import type * as Terminal from 'effect/Terminal'
import { MentionsMenu } from '../src/app/mentions.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'
import { charInput, keyInput } from './harness.ts'

/**
 * VISION 4.14 in the terminal: `@` in the composer offers the thread workspace's files (`fs.mentions`), the other
 * threads and the agents a delegation can name, and picking one inserts the token the agent loop resolves
 * (`@notrecode/runtime-contracts/mention-tokens`). Driven through the real decoder, `step` and `view`, so every assertion is
 * about the screen a person would see.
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

const base = (change: Partial<Model> = {}, size = { width: 80, height: 24 }): Model => ({
  ...TuiModel.initial({ ...size, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads: [thread('t1', 'Fix the flaky watcher test', 5), thread('t2', 'Port the inbox to the TUI', 4)],
  selected: 't1',
  agents: [{ id: 'default', description: '', model: null, systemPrompt: '', tools: [], approvalMode: 'inherit', maxSteps: 20, isDefault: true }],
  ...change,
})

/** The TUI's loop without a terminal: decoder → `step` → view, one input at a time. */
const drive = (start: Model) => {
  let model = start
  let frame: Frame = view(model, darkTheme)
  const commands: Array<Command> = []
  const decode = makeInputDecoder()
  const send = (msg: Msg) => {
    const next = step(model, msg, frame.hits)
    model = next.model
    commands.push(...next.commands)
    frame = view(model, darkTheme)
  }
  const feed = (inputs: ReadonlyArray<Terminal.UserInput>) => {
    for (const input of inputs) for (const event of decode(input)) send({ _tag: 'Input', event })
  }
  return {
    get model() {
      return model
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

const loaded = (
  query: string,
  files: ReadonlyArray<string>,
  backlog: ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }> = [],
) => ({ _tag: 'MentionsLoaded' as const, thread: 't1', query, files, backlog, error: '' })

describe('the TUI composer @ menu', () => {
  it('typing @ opens the menu, offers the other threads and the agents, and asks for the workspace paths', () => {
    const tui = drive(base())
    tui.type('read @')
    assert.isTrue(MentionsMenu.isOpen(tui.model))
    const read = tui.commands.filter(command => command._tag === 'LoadMentions')
    assert.deepStrictEqual(read, [{ _tag: 'LoadMentions', thread: 't1', query: '' }], 'the paths of the thread workspace are read once')
    const screen = tui.screen
    assert.include(screen, 'mentions 2', 'the other thread and the default agent, before any path arrived')
    assert.include(screen, 'Port the inbox to the TUI')
    assert.include(screen, 'default')
  })

  it('the read fills the file rows, and a read for another query is ignored', () => {
    const tui = drive(base())
    tui.type('@')
    tui.send(loaded('', ['src/main.ts', 'docs/README.md']))
    assert.include(tui.screen, 'src/main.ts')
    // The paths rank by query server-side; a stale read answers for a mention nobody types any more.
    tui.type('src')
    tui.send(loaded('stale', ['gone/from-an-older-query.ts']))
    assert.notInclude(tui.screen, 'gone/from-an-older-query.ts')
    assert.notInclude(tui.screen, 'src/main.ts')
  })

  it('a @b: prefix lists backlog items and Enter inserts the @backlog: token', () => {
    const tui = drive(base())
    tui.type('see @b:ship')
    tui.send(loaded('ship', [], [{ id: 'k3f9', title: 'Ship the strip', status: 'todo' }]))
    assert.include(tui.screen, 'Ship the strip')
    assert.deepStrictEqual(
      MentionsMenu.rows(tui.model).map(row => [row.kind, row.target]),
      [['backlog', 'k3f9']],
    )
    tui.press('return')
    assert.strictEqual(tui.model.composer.text, 'see @backlog:k3f9 ')
  })

  it('a busy @ menu keeps every kind, the backlog included', () => {
    const many = <A>(count: number, of: (index: number) => A) => Array.from({ length: count }, (_, index) => of(index))
    const tui = drive(
      base({
        threads: [thread('t1', 'Fix the flaky watcher test', 5), ...many(6, index => thread(`x${index}`, `Other thread ${index}`, index))],
        agents: many(6, index => ({
          id: `agent-${index}`,
          description: 'An agent.',
          model: null,
          systemPrompt: '',
          tools: [],
          approvalMode: 'inherit' as const,
          maxSteps: 20,
          isDefault: false,
        })),
      }),
    )
    tui.type('@')
    tui.send(
      loaded(
        '',
        many(6, index => `dir/file-${index}.ts`),
        [{ id: 'k3f9', title: 'Ship the strip', status: 'todo' }],
      ),
    )
    assert.strictEqual(MentionsMenu.rows(tui.model).at(-1)?.target, 'k3f9')
  })

  it('a typed kind narrows the list, and only paths are ever read', () => {
    const tui = drive(base())
    tui.type('@thread:')
    const rows = MentionsMenu.rows(tui.model)
    assert.deepStrictEqual(
      rows.map(row => row.kind),
      ['thread'],
    )
    assert.deepStrictEqual(
      rows.map(row => row.target),
      ['t2'],
    )
    assert.isFalse(
      tui.commands.some(command => command._tag === 'LoadMentions' && command.query.startsWith('thread:')),
      'threads are already in the model: a typed @thread: asks the kernel for nothing',
    )
    // A target that matches nothing lists nothing, and the menu says so instead of drawing an empty workspace.
    tui.type('zzz')
    assert.deepStrictEqual(MentionsMenu.rows(tui.model), [])
    assert.include(tui.screen, 'nothing matches')
  })

  it('Enter inserts the picked row as a token and leaves the message unsent', () => {
    const tui = drive(base())
    tui.type('see @thread:port')
    tui.press('return')
    assert.strictEqual(tui.model.composer.text, 'see @thread:t2 ')
    assert.isFalse(MentionsMenu.isOpen(tui.model))
    assert.isFalse(
      tui.commands.some(command => command._tag === 'SendAndRun' || command._tag === 'CreateThread'),
      'a menu never sends the message',
    )
    assert.strictEqual(tui.model.composer.caret, 'see @thread:t2 '.length)
  })

  it('the arrows move the active row and Esc hides the menu keeping what was typed', () => {
    const tui = drive(base())
    tui.type('@')
    assert.strictEqual(tui.model.mentions.index, 0)
    tui.press('down')
    assert.strictEqual(tui.model.mentions.index, 1)
    tui.press('up', 'up')
    assert.strictEqual(tui.model.mentions.index, 1, 'the selection wraps over two rows')
    tui.press('escape')
    assert.isFalse(MentionsMenu.isOpen(tui.model))
    assert.strictEqual(tui.model.composer.text, '@', 'Esc leaves the text as typed')
    assert.notInclude(tui.screen, 'mentions')
  })

  it('completes the @ word at the caret: typed mid-draft, Enter replaces that word and keeps the rest', () => {
    const tui = drive(base())
    tui.type('see  later')
    tui.press('left', 'left', 'left', 'left', 'left', 'left')
    tui.type('@thread:port')
    assert.strictEqual(tui.model.composer.text, 'see @thread:port later')
    assert.isTrue(MentionsMenu.isOpen(tui.model), 'the menu answers for the word the caret is in, not the end of the draft')
    tui.press('return')
    assert.strictEqual(tui.model.composer.text, 'see @thread:t2 later', 'the text after the caret stays, with one space between')
    assert.strictEqual(tui.model.composer.caret, 'see @thread:t2 '.length, 'the caret lands after the token and its space')
  })

  it('a caret moved away from the @ word closes the menu, and a word mid-draft asks for its own paths', () => {
    const tui = drive(base())
    tui.type('@src')
    assert.isTrue(MentionsMenu.isOpen(tui.model))
    tui.press('home')
    assert.isFalse(MentionsMenu.isOpen(tui.model), 'the caret left the mention: Enter sends rather than picking a row')
    tui.press('end')
    tui.type(' then @doc')
    tui.press('left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left', 'left')
    assert.strictEqual(tui.model.composer.caret, '@src'.length)
    assert.isTrue(MentionsMenu.isOpen(tui.model))
    assert.deepStrictEqual(
      tui.commands.filter(command => command._tag === 'LoadMentions').at(-1),
      { _tag: 'LoadMentions', thread: 't1', query: 'src' },
      'the caret back inside @src reads the paths for src, not for the word that ends the draft',
    )
  })

  it('draws the @ menu at 80x24', async () => {
    const tui = drive(base())
    tui.type('read @')
    tui.send(loaded('', ['src/main.ts', 'docs/README.md', 'apps/tui/src/app/mentions.ts']))
    await expect(tui.screen).toMatchFileSnapshot('./__screens__/flow-mentions-menu-80x24.txt')
  })

  it('draws the @ menu at 120x40', async () => {
    const tui = drive(base({}, { width: 120, height: 40 }))
    tui.type('read @')
    tui.send(loaded('', ['src/main.ts', 'docs/README.md', 'apps/tui/src/app/mentions.ts']))
    await expect(tui.screen).toMatchFileSnapshot('./__screens__/flow-mentions-menu-120x40.txt')
  })

  it('@ inside a word stays the character typed', () => {
    const tui = drive(base())
    tui.type('mail me at a@b')
    assert.isFalse(MentionsMenu.isOpen(tui.model))
    assert.isFalse(tui.commands.some(command => command._tag === 'LoadMentions'))
    assert.strictEqual(tui.model.composer.text, 'mail me at a@b')
  })
})
