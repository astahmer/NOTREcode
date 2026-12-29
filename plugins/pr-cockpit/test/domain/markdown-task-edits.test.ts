import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { setMarkdownTaskChecked, taskListMarkerOffset } from '../../src/domain/markdown-task-edits.ts'

describe('taskListMarkerOffset', () => {
  it('finds the marker after a bullet, an ordered list number, or on the next line inside a blockquote', () => {
    const markdown = ['- [ ] First', '- [x] Second', '  - [X] Nested', '1. [ ] Ordered', '2) [x] Paren', '> - [ ] Quoted'].join('\n')
    let start = 0
    for (const line of markdown.split('\n')) {
      const itemStart = start + line.search(/[-+*0-9]/u)
      const marker = start + line.indexOf('[')
      expect(taskListMarkerOffset(markdown, itemStart)).toBe(marker)
      start += line.length + 1
    }

    expect(taskListMarkerOffset('-\n>   [ ] On the next line', 0)).toBe(6)
  })

  it('keeps CRLF and reads offsets across it byte for byte', () => {
    const markdown = '- [ ] First\r\n- [x] Second\r\n'
    expect(taskListMarkerOffset(markdown, 0)).toBe(2)
    const secondStart = markdown.indexOf('- [x] Second')
    expect(taskListMarkerOffset(markdown, secondStart)).toBe(secondStart + 2)
    expect(taskListMarkerOffset('-\r\n  [ ] Task\r\n', 0)).toBe(5)
  })

  it('returns null for a line that is not a task item or for an out-of-range start', () => {
    expect(taskListMarkerOffset('- text\n', 0)).toBeNull()
    expect(taskListMarkerOffset('- [y] bad\n', 0)).toBeNull()
    expect(taskListMarkerOffset('- [ ] ok\n', 99)).toBeNull()
  })
})

describe('setMarkdownTaskChecked', () => {
  const markdown = '- [ ] First\n- [x] Second\n'

  it('checks and unchecks the task marker at the supplied offset', () => {
    expect(setMarkdownTaskChecked(markdown, 2, true)).toBe('- [x] First\n- [x] Second\n')
    expect(setMarkdownTaskChecked(markdown, 14, false)).toBe('- [ ] First\n- [ ] Second\n')
    expect(setMarkdownTaskChecked('1. [X] Ordered\n', 3, false)).toBe('1. [ ] Ordered\n')
    expect(setMarkdownTaskChecked('1. [X] Ordered\n', 3, true)).toBe('1. [x] Ordered\n')
  })

  it('keeps CRLF and every other character byte for byte apart from the one edited', () => {
    const crlf = '- [ ] First\r\n- [x] Second 😀\r\n'
    expect(setMarkdownTaskChecked(crlf, 2, true)).toBe('- [x] First\r\n- [x] Second 😀\r\n')
    const second = crlf.indexOf('[x]')
    expect(setMarkdownTaskChecked(crlf, second, false)).toBe('- [ ] First\r\n- [ ] Second 😀\r\n')
    const nextLine = '-\r\n  [ ] Task\r\n'
    expect(setMarkdownTaskChecked(nextLine, 5, true)).toBe('-\r\n  [x] Task\r\n')
  })

  it('changes only the chosen one of two identical lines', () => {
    const same = '- [ ] Same\n- [ ] Same\n'
    const first = same.indexOf('[ ]')
    const second = same.lastIndexOf('[ ]')
    expect(setMarkdownTaskChecked(same, second, true)).toBe('- [ ] Same\n- [x] Same\n')
    expect(setMarkdownTaskChecked(same, first, true)).toBe('- [x] Same\n- [ ] Same\n')
  })

  it('leaves the document unchanged for a stale or invalid marker offset', () => {
    expect(setMarkdownTaskChecked(markdown, 0, true)).toBe(markdown)
    expect(setMarkdownTaskChecked(markdown, 200, true)).toBe(markdown)
    expect(setMarkdownTaskChecked(markdown, -1, true)).toBe(markdown)
    expect(setMarkdownTaskChecked('- [y] Bad\n', 2, true)).toBe('- [y] Bad\n')
    expect(setMarkdownTaskChecked('- [ ]\n', 4, true)).toBe('- [ ]\n')
  })
})
