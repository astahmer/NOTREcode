import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { viewerGoto, viewerOpen, viewerWatch } from './contracts.ts'

const opened = { _tag: 'Text', lines: ['{panel}\t{link}'] } as const

/**
 * The viewer on every channel: `notre viewer open rev:main` (the source as its short text) and `notre viewer goto`, the agent and MCP tools of the same names, and the web
 * palette. Opening a view changes nothing stored, so neither is destructive; both act only when the person asked.
 */
export const exposures = whenLoaded(
  exposeTools({
    name: 'code-viewer',
    entries: [
      { _tag: 'Tool', operation: viewerOpen.id, title: 'Open in viewer', cli: { positional: ['sourceText'] }, render: opened },
      { _tag: 'Tool', operation: viewerGoto.id, title: 'Go to a place in the viewer', render: opened },
      {
        _tag: 'Internal',
        operation: viewerWatch.id,
        reason: 'subscription: a viewer panel and the page that opens new ones listen for viewer.open and viewer.goto; those two are the exposed commands',
      },
    ],
  }),
)
