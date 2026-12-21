import { assert, describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { markdownLines } from '../src/app/markdown.ts'
import { darkTheme, type Theme } from '../src/app/theme.ts'
import { Canvas } from '../src/render/screen.ts'

/** The rows a Markdown source draws, one string per terminal row (plans/17 MD1). */
const draw = (source: string, width: number, theme: Theme = darkTheme): ReadonlyArray<string> =>
  markdownLines(source, width, theme).map(line => line.spans.map(span => span.text).join(''))

/** One frame of `answer` at `columns` × `rows`, as plain text: the recorded capture a snapshot compares. */
const frame = (answer: string, columns: number, rows: number): string => {
  const screen = Canvas.create(columns, rows)
  markdownLines(answer, columns, darkTheme).forEach((line, y) => {
    let x = 0
    for (const span of line.spans) x = Canvas.put(screen, x, y, span.text, span.style)
  })
  return Canvas.toPlainText(screen)
}

/** A nested answer of the shape a model writes: a note, bullets, an ordered list under a bullet, and a sub-bullet. */
const answer = [
  'Three things to check:',
  '',
  '- the parser keeps each item',
  '  - a nested bullet sits two columns in',
  '    1. an ordered list under the bullet',
  '    2. counting from one',
  '- the renderer indents it',
  '',
  '1. first',
  '2. second',
].join('\n')

describe('nested markdown lists', () => {
  it('keeps a named HTML comment hidden, with no blank rows left where it stood', () => {
    assert.deepStrictEqual(draw('Here it is.\n\n<!--betterui\ncard "Hi"\n-->\n\nDone.', 80), ['Here it is.', '', 'Done.'])
  })

  it('indents nested bullets under the item they belong to', () => {
    assert.deepStrictEqual(draw('- parent\n  - child\n    - grandchild', 80), ['• parent', '  • child', '    • grandchild'])
  })

  it('keeps a mixed ordered list under a bullet, counting from its own first number', () => {
    assert.deepStrictEqual(draw('- a\n  1. one\n  2. two\n- b', 80), ['• a', '  1. one', '  2. two', '• b'])
  })

  it('numbers an ordered list from the number it starts at', () => {
    assert.deepStrictEqual(draw('5. five\n6. six', 80), ['5. five', '6. six'])
  })

  it('aligns wrapped text and its children under the marker', () => {
    assert.deepStrictEqual(draw('- a parent item long enough to wrap over lines\n  - child', 20), [
      '• a parent item long',
      '  enough to wrap',
      '  over lines',
      '  • child',
    ])
  })
})

describe('nested markdown list frame', () => {
  it.live('records the answer at 80x24', () =>
    Effect.promise(() => expect(frame(answer, 80, 24)).toMatchFileSnapshot('./__screens__/markdown-nested-lists-80x24.txt')),
  )
})
