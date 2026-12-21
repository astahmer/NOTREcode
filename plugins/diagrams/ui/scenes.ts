import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * One Mermaid block (`plugins/diagrams/src/ui/mermaid.ts`) as the timeline draws it under a code block's bar: a fence with
 * no source, the frame holding its place before the slot hands it code, an unsupported diagram keeping its source, and a
 * flowchart on a desktop and on a phone. The island reads no operation; the viewer hands each scene its fence
 * (`apps/web/sandbox/islands.ts`).
 */
export default defineScenes({
  plugin: 'diagrams',
  scenes: [
    { id: 'diagrams-empty', label: 'An empty mermaid fence says so', state: 'empty', viewport: 'desktop', fixtures: [] },
    { id: 'diagrams-loading', label: 'The frame holds its height before the block’s code arrives', state: 'loading', viewport: 'desktop', fixtures: [] },
    { id: 'diagrams-error', label: 'An unsupported diagram keeps its readable source', state: 'error', viewport: 'desktop', fixtures: [] },
    { id: 'diagrams-populated', label: 'A flowchart drawn in its sandboxed frame', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'diagrams-phone', label: 'The same flowchart on a phone', state: 'phone', viewport: 'phone', fixtures: [] },
  ],
})
