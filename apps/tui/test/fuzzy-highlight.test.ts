import { describe, expect, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { Fuzzy } from '../src/app/fuzzy.ts'
import { type Model, TuiModel } from '../src/app/model.ts'
import { Slash } from '../src/app/slash.ts'
import { darkTheme, monoTheme } from '../src/app/theme.ts'
import { type Frame, view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'
import type { Style } from '../src/render/style.ts'

/**
 * Which letters matched in the palette and the `/` list: `fuzzy.ts` returns the positions, and the rows draw those
 * characters in the accent style (bold in the mono theme). A plain-text frame cannot show a style, so the styles are
 * read from the screen's cells; the frames at the end prove the layout stayed the same.
 */

const tool = (operation: string, description: string): ToolDescriptor => ({
  operation,
  kind: 'query',
  description,
  readOnly: true,
  destructive: false,
  inputSchema: {},
  outputSchema: {},
})

const tools: ReadonlyArray<ToolDescriptor> = [
  tool('threads.list', 'One page of threads, most recently updated first.'),
  tool('threads.rename', 'Rename a thread. Runs only when the person asked.'),
  tool('agent.mode', 'Set the working mode of the next turns.'),
  tool('todos.get', 'The plan of a thread.'),
  tool('policies.list', 'Every policy the installation holds.'),
]

const model = (width: number, height: number, change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width, height, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  tools,
  ...change,
})

const palette = (query: string, index = 0): Model => model(80, 24, { overlay: { _tag: 'Palette', query: { text: query, caret: query.length }, index } })

const typed = (text: string, index = 0): Model =>
  model(80, 24, { focus: 'composer', composer: { text, caret: text.length }, slash: { index, dismissed: false } })

/** The cells the first occurrence of `needle` covers, one style per character. */
const cells = (frame: Frame, needle: string): ReadonlyArray<Style> => {
  const lines = Canvas.toPlainText(frame.screen).split('\n')
  const y = lines.findIndex(line => line.includes(needle))
  if (y < 0) throw new Error(`no row holds ${needle}:\n${lines.join('\n')}`)
  const x = (lines[y] ?? '').indexOf(needle)
  return Array.from(needle, (_, offset) => frame.screen.styles[y * frame.screen.width + x + offset] ?? {})
}

/** Which characters of `needle` are bold: the accent style of the mono theme. */
const bold = (frame: Frame, needle: string): string =>
  needle
    .split('')
    .filter((_, index) => cells(frame, needle)[index]?.bold === true)
    .join('')

const screen = (drawn: Model, theme = darkTheme) => Canvas.toPlainText(view(drawn, theme).screen)

describe('match positions in the palette and the slash list', () => {
  it('marks where each typed character landed in the label', () => {
    expect(Fuzzy.positions('thr', 'threads')).toEqual([0, 1, 2])
    expect(Fuzzy.positions('thl', 'threads.list')).toEqual([0, 1, 8])
    expect(Fuzzy.positions('THR', 'Threads list')).toEqual([0, 1, 2])
    expect(Fuzzy.positions('xyz', 'threads')).toBeNull()
    expect(Fuzzy.positions('', 'threads')).toEqual([])
  })

  it('ranks the exact-prefix name first: `/pl` lists `plan`, then `policies`', () => {
    const names = Slash.rows(typed('/pl')).map(row => row.name)
    expect(names[0]).toBe('plan')
    expect(names.indexOf('policies')).toBeGreaterThan(0)
  })

  it('draws the matched letters of a palette row in the accent style', () => {
    const frame = view(palette('thr'), monoTheme)
    // The active row keeps its inverse highlight and bolds the three letters that matched.
    expect(bold(frame, 'threads.list')).toBe('thr')
    expect(bold(frame, 'threads.rename')).toBe('thr')
    expect(cells(frame, 'threads.list')[3]?.inverse).toBe(true)
  })

  it('draws the matched letters of the slash list in the accent style', () => {
    const frame = view(typed('/pl'), monoTheme)
    // The drawn label carries the slash, so `p` and `l` sit one column after it.
    expect(bold(frame, '/plan')).toBe('pl')
    expect(bold(frame, '/policies')).toBe('pl')
  })

  it('shows what matched in the palette and the slash list', async () => {
    await expect(screen(palette('thr'))).toMatchFileSnapshot('./__screens__/fuzzy-highlight-palette-80x24.txt')
    await expect(screen(typed('/pl'))).toMatchFileSnapshot('./__screens__/fuzzy-highlight-slash-80x24.txt')
  })
})
