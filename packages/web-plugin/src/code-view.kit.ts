import { Mount } from '@effect/ui'
import { CodeView, defaultHighlightMax } from './code-view.ts'
import { css } from '@notrecode/design/css'
import type { KitEntry } from './kit.ts'

const base = `export const limit = (input: Input) => {
  const max = input.max ?? 20
  return Math.min(max, 100)
}
`

const head = `export const limit = (input: Input) => {
  const max = input.max ?? defaultTurns
  return Math.min(max, ceiling)
}
`

const box = css.class({ width: '100%', minWidth: 0, maxHeight: '240px', overflow: 'auto' })

const args = (layout: 'unified' | 'split') => ({
  path: 'src/limit.ts',
  base,
  head,
  layout,
  side: 'head' as const,
  line: 0,
  reveal: 0,
  chunk: { count: 0, delta: 1 },
  search: 0,
  collapse: true,
  marks: [{ side: 'head' as const, line: 2 }],
  highlightMax: defaultHighlightMax,
})

export const codeViewKit: KitEntry = {
  id: 'code-view',
  title: 'Code view',
  group: 'Display',
  source: "import { CodeView } from '@notrecode/web-plugin/code-view'",
  covers: ['@notrecode/web-plugin/code-view'],
  description:
    'The one code renderer (CodeMirror): a file, or its base against its head unified or split, unchanged runs folded, coloured off the page thread. The code viewer and the Review panel draw with it; a click places the cursor, `c` asks for a line comment, `n`/`N` walk the changes.',
  keywords: ['diff', 'code', 'file', 'review', 'merge', 'highlight', 'codemirror'],
  props: [
    { name: 'base / head', type: 'string | null', description: 'The two texts; one null draws the other alone.' },
    { name: 'layout', type: "'unified' | 'split'", description: 'One column with removed lines inline, or the two sides side by side.' },
    { name: 'collapse', type: 'boolean', description: 'Fold the unchanged runs into bars that open.' },
    { name: 'chunk', type: '{ count, delta }', description: 'A counter: each increase moves to the next (1) or previous (-1) change.' },
    { name: 'marks', type: 'Array<{ side, line }>', description: 'Lines that carry a comment.' },
    { name: 'highlightMax', type: 'number', default: '200000', description: 'Files over this many bytes stay plain text.' },
  ],
  usage: "h.div.onMount(CodeView({ path, base, head, layout: 'unified', … }).pipe(Mount.map(toMessage)))",
  examples: [
    {
      id: 'unified',
      label: 'Unified, a commented line marked',
      states: ['default'],
      code: "h.div.onMount(CodeView({ path, base, head, layout: 'unified', collapse: true, … }))",
      render: (h, act) => h.div.class(box).onMount(CodeView(args('unified')).pipe(Mount.map(event => act(event._tag)))),
    },
    {
      id: 'split',
      label: 'Split',
      states: ['variant'],
      code: "h.div.onMount(CodeView({ path, base, head, layout: 'split', … }))",
      render: (h, act) => h.div.class(box).onMount(CodeView(args('split')).pipe(Mount.map(event => act(event._tag)))),
    },
  ],
}
