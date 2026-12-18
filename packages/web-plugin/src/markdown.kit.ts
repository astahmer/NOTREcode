import { type KitEntry, kitLayout } from './kit.ts'
import { InlineMarkdown, markdownNodes } from './markdown.ts'
import { prose } from './markdown-blocks.ts'

const sample = `### Plan

The helper lives in \`src/add.ts\` and **adds** two numbers.

1. Write the failing test
2. Fix the overflow

\`\`\`ts
export const add = (a: number, b: number) => a + b
\`\`\`

| File | Lines |
| ---- | ----- |
| add.ts | 3 |
`

export const markdownKit: KitEntry = {
  id: 'markdown',
  title: 'Markdown',
  group: 'Display',
  source: "import { markdownNodes, InlineMarkdown } from '@notrecode/web-plugin/markdown'; import { prose } from '@notrecode/web-plugin/markdown-blocks'",
  covers: ['@notrecode/web-plugin/markdown', '@notrecode/web-plugin/markdown-blocks', '@notrecode/web-plugin/link-nodes'],
  description:
    'The one Markdown renderer: messages, plans, docs. Blocks in a prose container with highlighted code; InlineMarkdown for one line inside a button or a row.',
  keywords: ['prose', 'code', 'table', 'text', 'render'],
  usage: 'h.div.class(prose).children(...markdownNodes(h, source))',
  examples: [
    {
      id: 'blocks',
      label: 'Blocks: heading, list, code, table',
      states: ['default'],
      code: 'h.div.class(prose).children(...markdownNodes(h, source))',
      render: h => h.div.class(prose).children(...markdownNodes(h, sample)),
    },
    {
      id: 'inline',
      label: 'Inline: one line, code and strong',
      states: ['variant'],
      code: "h.span.children(InlineMarkdown(h, 'Rename `kit.ts` **now**'))",
      render: h => h.span.class(kitLayout.cut).children(InlineMarkdown(h, 'Rename `kit.ts` **now**')),
    },
  ],
}
