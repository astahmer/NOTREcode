import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The header's Open in editor split button (`plugins/host-open/src/ui/picker.ts`): no editor found and a failed read draw
 * nothing (never a dead button), a read in flight draws nothing yet, and the populated scene is the split with Zed
 * preferred over VS Code. A phone hides it: a phone is never the server's screen.
 */

const editors = (preferred: 'zed' | null) => ({
  ok: true as const,
  output: {
    editors: [
      { id: 'vscode', label: 'VS Code' },
      { id: 'zed', label: 'Zed' },
      { id: 'file-manager', label: 'File manager' },
    ],
    preferred,
  },
})

export default defineScenes({
  plugin: 'host-open',
  scenes: [
    {
      id: 'host-open-empty',
      label: 'No editor found on this machine',
      state: 'empty',
      viewport: 'desktop',
      drawsNothing: 'with no editor there is no button to press',
      fixtures: [{ operation: 'machine.editors', reply: { ok: true, output: { editors: [], preferred: null } } }],
    },
    { id: 'host-open-loading', label: 'Looking for editors', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'host-open-error',
      label: 'The editor list could not be read',
      state: 'error',
      viewport: 'desktop',
      drawsNothing: 'an unknown list of editors offers no button',
      fixtures: [{ operation: 'machine.editors', reply: { ok: false, error: 'UnknownOperation: machine.editors is not served to this page' } }],
    },
    {
      id: 'host-open-populated',
      label: 'Open in Zed, with VS Code and the file manager in the menu',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'machine.editors', reply: editors('zed') }],
    },
    {
      id: 'host-open-phone',
      label: 'A phone draws no Open button',
      state: 'phone',
      viewport: 'phone',
      drawsNothing: 'a phone is never the server’s screen, so it hides the button',
      fixtures: [{ operation: 'machine.editors', reply: editors('zed') }],
    },
  ],
})
