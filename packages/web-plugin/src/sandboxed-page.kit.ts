import type { KitEntry } from './kit.ts'
import { SandboxedPage } from './sandboxed-page.ts'

const page = '<h1>Weekly report</h1><p>Drawn in a frame that reaches neither the network nor this page.</p>'

export const sandboxedPageKit: KitEntry = {
  id: 'sandboxed-page',
  title: 'Sandboxed page',
  group: 'Display',
  source: "import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'",
  covers: ['@notrecode/web-plugin/sandboxed-page'],
  description:
    "HTML an agent wrote, in a sandboxed frame with the page's theme and no network, where its own scripts run. With `fit` it is as tall as its content between two bounds; without, it fills the box its class gives it.",
  keywords: ['iframe', 'html', 'preview', 'artifact'],
  usage: 'SandboxedPage.frame(h, { label, html, fit: { min: 48, max: 320 } }).class(styles.frame)',
  examples: [
    {
      id: 'fitted',
      label: 'As tall as its page',
      states: ['default'],
      code: "SandboxedPage.frame(h, { label: 'Weekly report', html, fit: { min: 48, max: 320 } })",
      render: h => SandboxedPage.frame(h, { label: 'Weekly report', html: page, fit: { min: 48, max: 320 } }),
    },
  ],
}
