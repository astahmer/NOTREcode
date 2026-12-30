import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { type EditorKey, type EditorState, lineEditor } from '../src/line-editor.ts'
import { expandMentions, mentionCandidates } from '../src/mentions.ts'

const { empty: emptyEditor, step: editorStep, complete: completeWith, completeMention, mentionTyping, render: renderLine } = lineEditor

/** A case that reads the disk (a mentioned file) or a scratch project. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A thread id as the store writes them. */
const threadId = '01JABCDEFGHJKMNPQRSTVWXYZ0'

const key = (name: string, options: Partial<EditorKey> = {}): EditorKey => ({ input: undefined, name, ctrl: false, meta: false, ...options })
const typed = (text: string): EditorKey => ({ input: text, name: text, ctrl: false, meta: false })

const press = (state: EditorState, ...keys: ReadonlyArray<EditorKey>) =>
  keys.reduce<{ state: EditorState; actions: Array<string> }>(
    (current, next) => {
      const step = editorStep(current.state, next)
      return { state: step.state, actions: [...current.actions, step.action._tag] }
    },
    { state, actions: [] },
  )

describe('line editor', () => {
  it('types, moves the cursor, deletes and submits; the line joins the history', () => {
    const result = press(emptyEditor([]), typed('helo'), key('left'), typed('l'), key('end'), typed('!'), key('return'))
    assert.strictEqual(result.actions.at(-1), 'Submit')
    assert.deepStrictEqual(result.state.history, ['hello!'])
    assert.strictEqual(result.state.buffer, '')
    const erased = press(emptyEditor([]), typed('abc'), key('backspace'), key('home'), key('delete'))
    assert.strictEqual(erased.state.buffer, 'b')
  })

  it('up and down browse the history and come back to the draft', () => {
    const start = press(emptyEditor(['first', 'second']), typed('draft'))
    const up = press(start.state, key('up'))
    assert.strictEqual(up.state.buffer, 'second')
    const upTwice = press(up.state, key('up'), key('up'))
    assert.strictEqual(upTwice.state.buffer, 'first')
    const back = press(upTwice.state, key('down'), key('down'))
    assert.strictEqual(back.state.buffer, 'draft')
  })

  it('Ctrl-C clears a line, then arms and leaves on an empty one; Ctrl-D leaves on an empty line only', () => {
    const cleared = press(emptyEditor([]), typed('half'), key('c', { ctrl: true }))
    assert.strictEqual(cleared.state.buffer, '')
    assert.deepStrictEqual(cleared.actions.at(-1), 'Redraw')
    const twice = press(cleared.state, key('c', { ctrl: true }), key('c', { ctrl: true }))
    assert.deepStrictEqual(twice.actions, ['ArmExit', 'Exit'])
    const typedAgain = press(cleared.state, key('c', { ctrl: true }), typed('x'), key('c', { ctrl: true }))
    assert.deepStrictEqual(typedAgain.actions, ['ArmExit', 'Redraw', 'Redraw'], 'typing disarms the exit')
    assert.deepStrictEqual(press(emptyEditor([]), key('d', { ctrl: true })).actions, ['Exit'])
    assert.deepStrictEqual(press(emptyEditor([]), typed('x'), key('d', { ctrl: true })).actions, ['Redraw', 'None'])
  })

  it('tab completes to the longest common prefix, and a unique match with a space', () => {
    const partial = completeWith(press(emptyEditor([]), typed('/ap')).state, ['/approve', '/agent', '/apply'])
    assert.strictEqual(partial.buffer, '/app')
    const unique = completeWith(press(emptyEditor([]), typed('/appr')).state, ['/approve', '/agent'])
    assert.strictEqual(unique.buffer, '/approve ')
    const common = completeWith(press(emptyEditor([]), typed('/a')).state, ['/approve', '/agent'])
    assert.strictEqual(common.buffer, '/a')
  })

  it('Shift+Tab asks to cycle the approval mode while Tab still completes', () => {
    assert.deepStrictEqual(press(emptyEditor([]), key('tab', { shift: true })).actions, ['Cycle'])
    assert.deepStrictEqual(press(emptyEditor([]), key('tab')).actions, ['Complete'])
    assert.deepStrictEqual(press(emptyEditor([]), typed('x'), key('tab', { shift: true })).state.buffer, 'x')
  })

  it('renders the line and puts the cursor back where it was', () => {
    const state = press(emptyEditor([]), typed('abc'), key('left'), key('left')).state
    assert.strictEqual(renderLine('> ', state), '\r\u001b[2K> abc\u001b[2D')
  })

  it('tab completes an @ mention to the token the web and TUI composers insert', () => {
    const state = press(emptyEditor([]), typed('look at @wor')).state
    // A thread titled `workspace audit`: the row its title matches, and the token `Mentions.token` writes for it.
    const rows = mentionCandidates({ kind: null, files: [], threads: [{ id: threadId, title: 'workspace audit' }], agents: [] })
    assert.deepStrictEqual(
      rows.map(row => row.token),
      [`@thread:${threadId}`],
    )
    assert.strictEqual(completeMention(state, rows).buffer, `look at @thread:${threadId} `)
  })
})

describe('the @ completion rows', () => {
  it('names the kinds a typed prefix narrows, and null while none is typed', () => {
    const state = press(emptyEditor([]), typed('look at @wor')).state
    assert.deepStrictEqual(mentionTyping(state), { kind: null, target: 'wor' })
    assert.deepStrictEqual(mentionTyping(press(emptyEditor([]), typed('@thread:abc')).state), { kind: 'thread', target: 'abc' })
    assert.deepStrictEqual(mentionTyping(press(emptyEditor([]), typed('@b:ship')).state), { kind: 'backlog', target: 'ship' })
    assert.deepStrictEqual(mentionTyping(press(emptyEditor([]), typed('@backlog:k3f9')).state), { kind: 'backlog', target: 'k3f9' })
    assert.isNull(mentionTyping(press(emptyEditor([]), typed('an email@example.com')).state), 'an @ inside a word is no mention')
    assert.isNull(mentionTyping(press(emptyEditor([]), typed('meet @peer:x')).state), 'an unknown kind completes nothing')
  })

  it('completes a thread by its title and by its short id, and an agent by its id', () => {
    const byTitle = mentionCandidates({ kind: null, files: [], threads: [{ id: threadId, title: 'workspace audit' }], agents: [] })
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@workspace audit')).state, byTitle).buffer, '@workspace audit', 'a space ends the mention')
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@01JABC')).state, byTitle).buffer, `@thread:${threadId} `)
    const byAgent = mentionCandidates({ kind: 'agent', files: [], threads: [], agents: [{ id: 'build' }] })
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@agent:bu')).state, byAgent).buffer, '@agent:build ')
  })

  it('completes a backlog item by its title or ref, through @b: or @backlog:', () => {
    const items = mentionCandidates({
      kind: null,
      files: [],
      threads: [],
      agents: [],
      backlog: [{ id: 'k3f9', title: 'Ship the strip' }],
    })
    assert.deepStrictEqual(
      items.map(row => row.token),
      ['@backlog:k3f9'],
    )
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@b:shi')).state, items).buffer, '@backlog:k3f9 ')
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@backlog:k3')).state, items).buffer, '@backlog:k3f9 ')
  })

  it('a busy list keeps every kind, the backlog included', () => {
    const many = <A>(count: number, of: (index: number) => A) => Array.from({ length: count }, (_, index) => of(index))
    const rows = mentionCandidates({
      kind: null,
      files: many(20, index => `dir/file-${index}.ts`),
      threads: many(20, index => ({ id: `thread-${index}`, title: `Thread ${index}` })),
      agents: many(20, index => ({ id: `agent-${index}` })),
      backlog: [{ id: 'k3f9', title: 'Ship the strip' }],
    })
    assert.isTrue(
      rows.some(row => row.token === '@backlog:k3f9'),
      'no total cut drops the last kind',
    )
  })

  it('inserts a path with a space as the %20 a composer writes', () => {
    const spaced = mentionCandidates({ kind: null, files: ['my notes.md'], threads: [], agents: [] })
    assert.strictEqual(completeMention(press(emptyEditor([]), typed('@my')).state, spaced).buffer, '@file:my%20notes.md ')
  })

  it('a row per kind carries its kind, so a second kind never eats the @ it was typed from', () => {
    const both = mentionCandidates({
      kind: null,
      files: ['src/world.ts'],
      threads: [{ id: threadId, title: 'workspace audit' }],
      agents: [],
    })
    assert.deepStrictEqual(
      both.map(row => row.token),
      ['@file:src/world.ts', `@thread:${threadId}`],
      'files first, as mentionKinds orders them',
    )
    const buffer = completeMention(press(emptyEditor([]), typed('look at @wor')).state, both).buffer
    assert.strictEqual(buffer, 'look at @wor', 'nothing longer is offered, so the line keeps what was typed')
  })
})

describe('a mentioned token', () => {
  live('a composer’s @file: token inlines the path it names, and a thread or agent token is left to the loop', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mention-' })
      yield* fs.writeFileString(path.join(project, 'spec.md'), 'remember the word banana\n')
      const file = yield* expandMentions({ text: 'look at @file:spec.md', project })
      assert.deepStrictEqual(file.attached, ['spec.md'], 'the token names the same file @spec.md does')
      assert.include(file.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n'), 'banana', 'the file’s text reaches the turn')
      const peer = yield* expandMentions({ text: 'compare @thread:01JABCDEFGHJKMNPQRSTVWXYZ0 and @agent:build', project })
      assert.deepStrictEqual(peer.attached, [], 'a thread and an agent are resolved by the loop, not read from disk')
      assert.deepStrictEqual(peer.missing, [], 'a token is never a missing file')
      assert.strictEqual(peer.parts.length, 1, 'no file part is made up for a token')
      const backlog = yield* expandMentions({ text: 'refs @backlog:k3f9 and @b:k3f9', project })
      assert.deepStrictEqual(backlog.attached, [], 'a backlog ref is resolved by its plugin, not read from disk')
      assert.deepStrictEqual(backlog.missing, [])
      assert.strictEqual(backlog.parts.length, 1)
    }),
  )
})
