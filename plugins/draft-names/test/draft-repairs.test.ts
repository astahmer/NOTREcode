// @vitest-environment happy-dom
import { describe, it, expect } from '@effect/vitest'
import { DraftQuestions } from '../src/ui/draft-questions.ts'
import { DraftNames, type ThingMark } from '../src/ui/draft-names.ts'

const mark = (id: string): ThingMark => ({ kind: 'thread', start: 0, end: 6, sure: false, options: [{ kind: 'thread', label: 'Orchid', id }] })
describe('draft questions', () => {
  it('never sends a workspace lookup without a scoped thread', () => {
    expect(DraftQuestions.fileInput('')).toBeNull()
    expect(DraftQuestions.fileInput('b')).toEqual({ thread: 'b', limit: 20000 })
  })
  it('refuses Yes during composition even when the matched words have not changed', () => {
    expect(DraftQuestions.canPress(true, 'orchid', 'orchid')).toBe(false)
    expect(DraftQuestions.canPress(false, 'orchid', 'orchid')).toBe(true)
  })
  it('silences the phrase despite candidate reorder without silencing a different phrase', () => {
    const key = DraftQuestions.key(mark('a'), 'orchid')
    expect(DraftQuestions.key(mark('b'), 'orchid')).toBe(key)
    expect(DraftQuestions.key(mark('a'), 'violet')).not.toBe(key)
  })
  it('keeps the question budget across mode remounts for the same draft', () => {
    const editor = document.createElement('div')
    const first = DraftQuestions.forEditor(editor, 'a')
    first.asked.add('one')
    first.asked.add('two')
    expect(DraftQuestions.forEditor(editor, 'a').asked.size).toBe(2)
    expect(DraftQuestions.forEditor(editor, 'b').asked.size).toBe(0)
  })
  // One title holds "orchid migration": one word alone names a thread only as the whole name of one title, so the reuse proof types two words.
  // The other 24 titles hold other words.
  it('reuses the matched names when editing after a shared title word', () => {
    const others = Array.from({ length: 24 }, (_, i) => ({ id: String(i), label: 'Lilac migration ' + i }))
    const names = new DraftNames({ files: [], parts: [], threads: [...others, { id: 'orchid', label: 'Orchid migration plan' }] })
    const options = (text: string) => names.read(text).flatMap(m => (m.kind === 'thread' ? [m.options] : []))[0]
    const first = options('orchid migration thread now')
    expect(first).toHaveLength(1)
    expect(options('orchid migration thread today')).toBe(first)
    names.setThreads([])
    expect(options('orchid migration thread today')).toBeUndefined()
  })
  it('reads a relative path and a dot file as one whole name', () => {
    const names = new DraftNames({ parts: [], threads: [], files: ['src/retry.ts', '.gitignore', '.github/workflows/ci.yml'] })
    const said = (text: string) => names.read(text).flatMap(m => (m.kind === 'file' ? [[text.slice(m.start, m.end), m.options[0]?.id]] : []))
    expect(said('fix ./src/retry.ts now')).toEqual([['./src/retry.ts', 'src/retry.ts']])
    expect(said('fix src/retry.ts now')).toEqual([['src/retry.ts', 'src/retry.ts']])
    expect(said('add it to .gitignore.')).toEqual([['.gitignore', '.gitignore']])
    expect(said('see ./.github/workflows/ci.yml')).toEqual([['./.github/workflows/ci.yml', '.github/workflows/ci.yml']])
    expect(said('hmm ...retry.ts')).toEqual([['retry.ts', 'src/retry.ts']])
  })
  it('leaves a path that starts outside the project alone', () => {
    const names = new DraftNames({ parts: [], threads: [], files: ['src/retry.ts'] })
    for (const text of ['fix ../src/retry.ts', 'fix ~/src/retry.ts', 'fix /src/retry.ts']) expect(names.read(text)).toEqual([])
  })
  it('limits the questions it asks by itself, not the ones a press asks for', () => {
    const names = new DraftNames({ parts: [], files: [], threads: ['Orchid', 'Violet', 'Tulip'].map(label => ({ id: label, label })) })
    const text = 'orchid thread, violet thread, tulip thread'
    expect(names.read(text)).toHaveLength(2)
    expect(names.read(text, Infinity)).toHaveLength(3)
  })
})
