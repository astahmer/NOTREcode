import type { PageAgentHost } from '@notrecode/webmcp/web/page-agent'
import { Effect } from 'effect'
import type { ShellRegistry } from './shell/shell-layout.ts'
import type { ShellMessage, ShellMessages, ShellModel } from './shell/shell-model.ts'

/**
 * The shell as the WebMCP glue (`@notrecode/webmcp/web/page-agent`) reads it: its Model now, and its page actions and
 * controller once an agent first asks for them. Loaded with that glue only, so the page's entry carries none of it.
 */
export const pageAgentHost = (options: {
  readonly messages: ShellMessages
  readonly model: () => ShellModel
  /** The page's registry, whose kinds `page.state` lists. */
  readonly registry: ShellRegistry
}): PageAgentHost<ShellMessage, ShellModel> => ({
  model: options.model,
  holds: pairing => options.model().webmcpPairing?.id === pairing && options.model().status === 'connected',
  autoPairing: () => options.model().webmcpAuto === 'pairing',
  openKinds: () => Object.values(options.model().panels.layout.panels).map(panel => panel.kind),
  controller: dispatch =>
    Effect.flatMap(
      Effect.promise(() => import('./page-agent-controller.ts')),
      module => module.pageAgentController({ ...options, dispatch }),
    ),
  paired: pairing => options.messages.WebMcpPaired(pairing),
  ended: error => options.messages.WebMcpPairEnded({ error }),
})
