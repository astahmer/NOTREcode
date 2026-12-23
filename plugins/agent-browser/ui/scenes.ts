import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { settingsFrame } from './frame-fixture.ts'

/**
 * The Thread browser panel's scenes (`plugins/agent-browser/src/ui/browser-panel.ts`): a browser that never opened a
 * page, the first read in flight, a read that timed out, and the page an agent is on — its title as the tab, its URL in
 * the address bar, the frame it captured — on a desktop and on a phone. A scene answers `browser.status`,
 * `browser.snapshot`, `browser.screenshot` and `threads.get`, so the viewer and the capture runner draw the real panel.
 *
 * The thread a scene draws is the viewer's own (`apps/web/sandbox/islands.ts` passes it as the island's `threadId`). The
 * plugin's off state needs its typed refusal, which a scene's failure fixture cannot carry: `browser-panel.effect.test.ts`
 * proves it instead.
 */

const thread = {
  ok: true as const,
  output: {
    id: 't1',
    title: 'Fix the settings form validation',
    project: '/Users/me/dev/notrecode',
    createdBy: { id: 'local', kind: 'human', installation: null },
    createdAt: 1_796_490_000_000,
    updatedAt: 1_796_490_000_000,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
}

const page = {
  ok: true as const,
  output: { generation: 3, url: 'http://127.0.0.1:5173/settings/profile', title: 'Settings · notrecode', nodes: [] },
}

const open = { ok: true as const, output: { open: true } }

const none = { ok: true as const, output: { open: false } }

const frame = { ok: true as const, output: { base64: settingsFrame } }

export default defineScenes({
  plugin: 'agent-browser',
  scenes: [
    {
      id: 'agent-browser-empty',
      label: 'A browser that never opened a page',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'browser.status', reply: none },
        { operation: 'threads.get', reply: thread },
      ],
    },
    { id: 'agent-browser-loading', label: 'Reading the thread browser', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'agent-browser-error',
      label: 'The page did not answer',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'browser.status', reply: open },
        { operation: 'browser.snapshot', reply: { ok: false, error: 'the browser for this thread did not answer within 30 seconds' } },
        { operation: 'threads.get', reply: thread },
      ],
    },
    {
      id: 'agent-browser-populated',
      label: 'The page the agent is on',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'browser.status', reply: open },
        { operation: 'browser.snapshot', reply: page },
        { operation: 'browser.screenshot', reply: frame },
        { operation: 'threads.get', reply: thread },
      ],
    },
    {
      id: 'agent-browser-phone',
      label: 'The page the agent is on, on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'browser.status', reply: open },
        { operation: 'browser.snapshot', reply: page },
        { operation: 'browser.screenshot', reply: frame },
        { operation: 'threads.get', reply: thread },
      ],
    },
  ],
})
