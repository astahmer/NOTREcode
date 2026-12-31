import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The output-style queries as tools: generated CLI commands, MCP tools, agent tools and palette actions. */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'outputStyles.list',
    title: 'List output styles',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'styles',
          lines: ['{name|pad:16}{origin|pad:9}{description}'],
          empty: 'no output styles; add a Markdown file under ~/.claude/output-styles or the project’s .claude/output-styles',
        },
        { each: 'diagnostics', lines: ['note: {.}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'outputStyles.get',
    title: 'Show an output style',
    cli: { positional: ['name'] },
    render: {
      _tag: 'Text',
      lines: ['{name}  ({origin})[[ — {path}]]', '{description}', '', '{content}'],
    },
  },
]
