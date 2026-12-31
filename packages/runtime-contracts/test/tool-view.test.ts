import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ToolViews } from '../src/tool-view.ts'
import type { ToolView } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/** A `ToolView`'s templates read over one call: the first whose every field is there is the line. */

const grep: ToolView = {
  _tag: 'ToolView',
  plugin: 'demo',
  id: 'demo.view.grep',
  tool: 'fs.grep',
  label: 'Grep',
  summary: ['{input.pattern} in {input.path}', '{input.pattern}'],
  result: ['{output.matches.length} matches', '{output.total} total'],
}

describe('ToolViews', () => {
  it('draws the first template every field fills, counts a list with .length, and nothing before the answer', () => {
    assert.strictEqual(ToolViews.summary(grep, { input: { pattern: 'TODO', path: 'src' } }), 'TODO in src')
    assert.strictEqual(ToolViews.summary(grep, { input: { pattern: 'TODO' } }), 'TODO', 'a missing path falls back to the next template')
    assert.strictEqual(ToolViews.summary(grep, { input: {} }), '', 'no template fills: no line')
    assert.strictEqual(ToolViews.result(grep, { input: {} }), '', 'no answer yet: no result line')
    assert.strictEqual(ToolViews.result(grep, { input: {}, output: { matches: [1, 2, 3], total: 3 } }), '3 matches')
    assert.strictEqual(ToolViews.result(grep, { input: {}, output: { total: 0 } }), '0 total', 'zero is a value')
    assert.strictEqual(ToolViews.summary({ ...grep, summary: ['{input.query}'] }, { input: { query: { nested: true } } }), '', 'an object is not a line')
  })

  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(grep), grep)
  })
})

/** A tool whose view declares no approval reading: its title, its arguments, never a per-tool case in a shell. */
describe('ToolViews.approval with no declared reading', () => {
  it('a long working directory keeps its last two folders; a path inside it reads relative', () => {
    const cwd = '/var/folders/_p/mx79mqqn6ss8755q205k8_340000gn/T/notrecode-multiplayer-composer-mhNLut/outside'
    assert.strictEqual(ToolViews.shortPath({ path: cwd }), '…/notrecode-multiplayer-composer-mhNLut/outside')
    assert.strictEqual(ToolViews.shortPath({ path: '/work/app' }), '/work/app')
    assert.strictEqual(ToolViews.shortPath({ path: `${cwd}/src/a.ts`, cwd }), 'src/a.ts')
    assert.strictEqual(ToolViews.shortPath({ path: 'notes.txt', cwd }), 'notes.txt')
  })

  it('another tool’s diff reads as its change and its command as the line it runs (Codex’s file_change and shell)', () => {
    const diff = 'math.js\n@@ -1 +1,2 @@\n const add = (a, b) => a + b;\n+export const sub = (a, b) => a - b;\n'
    const edit = ToolViews.approval({ view: undefined, label: 'Edit', input: { changes: [{ path: 'math.js', diff: '' }], diff }, cwd: null })
    assert.deepStrictEqual(edit.lines, [
      { sign: ' ', text: 'math.js' },
      { sign: ' ', text: '@@ -1 +1,2 @@' },
      { sign: ' ', text: ' const add = (a, b) => a + b;' },
      { sign: '+', text: 'export const sub = (a, b) => a - b;' },
    ])
    const run = ToolViews.approval({ view: undefined, label: 'Run', input: { command: 'sleep 90 && echo SLEPT', description: 'wait' }, cwd: null })
    assert.deepStrictEqual(run.lines, [
      { sign: '$', text: 'sleep 90 && echo SLEPT' },
      { sign: ' ', text: 'description: wait' },
    ])
  })

  it('any other tool reads by its title with its arguments as lines, a url as Network; a redacted call previews nothing', () => {
    const other = ToolViews.approval({ view: grep, label: 'Fixture journal', input: { note: 'one' }, cwd: null })
    assert.deepInclude(other, { verb: 'Fixture journal', noun: '', target: '', risk: null })
    assert.deepStrictEqual(other.lines, [{ sign: ' ', text: 'note: one' }])
    assert.strictEqual(ToolViews.approval({ view: undefined, label: 'Open', input: { url: 'https://example.com' }, cwd: null }).risk, 'Network')
    assert.deepStrictEqual(ToolViews.approval({ view: undefined, label: 'Fixture journal', input: '[redacted:arguments]', cwd: null }), {
      verb: 'Fixture journal',
      noun: '',
      target: '',
      risk: null,
      special: false,
      lines: [],
    })
  })

  it('a declared reading decodes as part of its ToolView', () => {
    const declared: ToolView = {
      ...grep,
      approval: { verb: 'Grep', noun: 'files', target: [{ field: 'pattern', read: 'text' }], risk: [{ when: 'always', text: 'Reads files' }] },
    }
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(declared), declared)
    assert.deepInclude(ToolViews.approval({ view: declared, label: 'Grep', input: { pattern: 'TODO' }, cwd: null }), {
      verb: 'Grep',
      target: 'TODO',
      risk: 'Reads files',
      lines: [],
    })
    assert.throws(() => Schema.decodeUnknownSync(UiContribution)({ ...grep, approval: { verb: 'Grep', noun: '', lines: { field: 'a.b', read: 'added' } } }))
  })
})

/** A group's line (DSH's process groups): each tool counts under its view's `activity`, the most frequent first. */
describe('ToolViews.groupLabel', () => {
  const views: ReadonlyArray<ToolView> = [
    { ...grep, tool: 'run', activity: { verb: 'Ran', one: 'command', many: 'commands' } },
    { ...grep, tool: 'read', activity: { verb: 'Read', one: 'file', many: 'files' } },
    { ...grep, tool: 'launch', activity: { verb: 'Coordinated', one: 'subagent', many: 'subagents', counted: false } },
    { ...grep, tool: 'message', activity: { verb: 'Coordinated', one: 'subagent', many: 'subagents', counted: false } },
  ]
  const viewOf = (tool: string) => views.find(view => view.tool === tool)

  it('counts each share, ranks the most frequent first, and counts an undescribed tool as a tool called', () => {
    assert.strictEqual(ToolViews.groupLabel({ tools: ['read', 'run', 'run', 'demo.x'], viewOf }), 'Ran 2 commands, read 1 file, called 1 tool')
  })

  it('names an uncounted share without a number: calls to the same subagents are no count of them (dshfiles)', () => {
    assert.strictEqual(ToolViews.groupLabel({ tools: ['run', 'launch', 'message', 'message'], viewOf }), 'Coordinated subagents, ran 1 command')
    assert.strictEqual(ToolViews.groupLabel({ tools: ['run', 'run', 'launch'], viewOf }), 'Ran 2 commands, coordinated subagents')
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(views[2]), views[2])
  })

  it('counts the lines a call adds and removes from the lines its view declares, and none for a read or a command', () => {
    const edit: ToolView = { ...grep, approval: { verb: 'Edit', noun: 'file', lines: { field: 'edits', read: 'edits' } } }
    const write: ToolView = { ...grep, approval: { verb: 'Write', noun: 'file', lines: { field: 'content', read: 'added' } } }
    const run: ToolView = { ...grep, approval: { verb: 'Run', noun: 'command', lines: { field: 'command', read: 'command' } } }
    assert.deepStrictEqual(ToolViews.lineCounts(edit, { edits: [{ old: 'a\nb', new: 'c' }] }), { added: 1, removed: 2 })
    assert.deepStrictEqual(ToolViews.lineCounts(write, { content: 'one\ntwo\n' }), { added: 2, removed: 0 })
    assert.isUndefined(ToolViews.lineCounts(run, { command: 'ls' }))
    assert.isUndefined(ToolViews.lineCounts(grep, { pattern: 'x' }))
    assert.isUndefined(ToolViews.lineCounts(write, '[redacted]'))
  })
})
